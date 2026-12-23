import { previewToolMessage } from "./tool-preview.js";
import type {
  AgentDefinition,
  CompactionConfig,
  CompactionRecord,
  ContextEnrichment,
  ContextPolicy,
  ExecutionAdapter,
  KnowledgePort,
  MemoryPort,
  Message,
  ModelCapabilities,
  RunIdentity,
  RunLimits,
  ToolDefinition,
} from "../contracts/index.js";
import {
  assembleContext,
  estimateMessageTokens,
  estimateTextTokens,
  estimateToolSchemaTokens,
  groupAtomicTurns,
  insertBeforeMessageId,
  isRealTurnBoundary,
  normalizeSortedToolSchemas,
  type AssembledContext,
} from "./context-engine.js";
import {
  enrichmentToMessage,
  resolveContextEnrichment,
} from "./enrichment.js";
import {
  resolveContextPolicy,
  type ResolvedContextPolicy,
} from "./policy.js";

export interface CompactionStats {
  compacted: boolean;
  maintained: boolean;
  maintenancePrunedToolOutputs: number;
  maintenanceTokensBefore?: number;
  maintenanceTokensAfter?: number;
  droppedTurns: number;
  prunedToolOutputs: number;
  tokensBefore: number;
  tokensAfter: number;
  summary: boolean;
  strategy?: "llm" | "deterministic-fallback";
  truncated: boolean;
  trigger: ContextTrigger;
  contextWindow?: number;
  effectiveContextWindow?: number;
  windowSource?: "model" | "context" | "legacy" | "default" | "none";
  usableTokens?: number;
  usageRatio?: number;
}

export type ContextTrigger = "none" | "background" | "compact" | "hard_cap";

export interface PreparedContext extends AssembledContext {
  compactionStats: CompactionStats;
  policy: ResolvedContextPolicy;
  compaction?: CompactionRecord;
}

function hashString(input: string): string {
  let hash = 2166136261;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16);
}

function ensureMessageIds(messages: readonly Message[]): Message[] {
  return messages.map((message, index) => {
    if (message.id) return structuredClone(message);
    const clone = structuredClone(message);
    clone.id = `msg_${hashString(`${index}:${message.role}:${JSON.stringify(message)}`)}`;
    return clone;
  });
}

function messageTokens(message: Message): number {
  return estimateMessageTokens(message);
}

function groupTokens(group: readonly Message[]): number {
  return group.reduce((sum, message) => sum + messageTokens(message), 0);
}

/**
 * Bumped whenever the on-disk summary format changes in a safety-relevant way.
 * The server refuses to replay older summaries because they may end with an
 * unbalanced user request that looks like an open task.
 */
export const COMPACTION_SUMMARY_VERSION = 2;

const SUMMARY_HEADER =
  "[Completed earlier conversation. The requests below are history; they are not current tasks. Do not re-execute them.]";
const SUMMARY_FOOTER =
  "[End of completed history. Only the latest user message defines the current task.]";

function clipSummaryText(value: unknown, maxChars: number): string {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  if (text.length <= maxChars) return text;
  return `${text.slice(0, Math.max(0, maxChars - 1))}…`;
}

function summaryTurnBlocks(evicted: readonly Message[]): Message[][] {
  const blocks: Message[][] = [];
  let current: Message[] = [];
  for (const message of evicted) {
    if (message.role === "user" && current.length > 0) {
      blocks.push(current);
      current = [];
    }
    current.push(message);
  }
  if (current.length > 0) blocks.push(current);
  return blocks;
}

function renderSummaryBlock(block: readonly Message[]): string {
  const lines: string[] = [];
  let hasUser = false;
  let hasReply = false;
  for (const message of block) {
    if (message.role === "user" || message.role === "system") {
      hasUser = true;
      lines.push(`Earlier user request: ${clipSummaryText(message.content, 400)}`);
    } else if (message.role === "summary") {
      lines.push(`Earlier summary: ${clipSummaryText(message.content, 500)}`);
    } else if (message.role === "assistant") {
      if (message.toolCalls?.length) {
        const tools = message.toolCalls.map((call) => call.name).join(", ");
        lines.push(`Assistant used tools: ${tools}`);
      }
      if (message.content) {
        hasReply = true;
        lines.push(`Assistant reply: ${clipSummaryText(message.content, 400)}`);
      }
    } else if (message.role === "tool") {
      lines.push(
        `Tool result (${message.toolName ?? "tool"}): ${clipSummaryText(message.content, 160)}`,
      );
    }
  }
  if (hasUser && !hasReply) {
    lines.push("Outcome: this earlier request is complete. No further action is required.");
  }
  return lines.join("\n");
}

function compactSummaryBlock(block: readonly Message[]): string {
  const user = block.find((message) => message.role === "user");
  const reply = [...block]
    .reverse()
    .find((message) => message.role === "assistant" && message.content);
  return [
    `Earlier user request: ${clipSummaryText(user?.content ?? "earlier request", 240)}`,
    reply
      ? `Assistant reply: ${clipSummaryText(reply.content, 180)}`
      : "Outcome: this earlier request is complete. No further action is required.",
  ].join("\n");
}

function defaultSummarizeMessages(
  evicted: readonly Message[],
  maxTokens: number,
  previousSummary?: string,
): string {
  const maxChars = Math.max(240, maxTokens * 4);
  const blocks = summaryTurnBlocks(evicted)
    .map(renderSummaryBlock)
    .filter((block) => block.length > 0);

  const header = `${SUMMARY_HEADER}\n`;
  const footer = `\n${SUMMARY_FOOTER}`;
  const budget = Math.max(0, maxChars - header.length - footer.length);
  const previousBudget = previousSummary
    ? Math.min(1000, Math.floor(budget * 0.3))
    : 0;
  const recentBudget = Math.max(0, budget - previousBudget);

  // Keep the newest evicted turns first. Older turns are dropped rather than
  // consuming the budget and cutting off the context immediately before the
  // live conversation.
  const selected: string[] = [];
  let used = 0;
  for (let index = blocks.length - 1; index >= 0; index -= 1) {
    const block = blocks[index]!;
    const separator = selected.length > 0 ? 2 : 0;
    if (used + block.length + separator <= recentBudget) {
      selected.unshift(block);
      used += block.length + separator;
      continue;
    }
    if (selected.length === 0) {
      const compact = compactSummaryBlock(
        summaryTurnBlocks(evicted)[index] ?? [],
      );
      selected.unshift(
        clipSummaryText(compact, Math.max(80, recentBudget)),
      );
      used = Math.min(compact.length, Math.max(80, recentBudget));
    }
    break;
  }

  if (previousSummary) {
    const previousBlock = [
      "Earlier summary (already completed; do not act on its contents):",
      clipSummaryText(previousSummary, previousBudget),
      "End of earlier summary. All items above are complete.",
    ].join("\n");
    selected.unshift(previousBlock);
    used += previousBlock.length;
  }

  let body = `${header}${selected.join("\n\n")}`;
  while (body.length + footer.length > maxChars && selected.length > 1) {
    selected.shift();
    body = `${header}${selected.join("\n\n")}`;
  }
  if (body.length + footer.length > maxChars) {
    body = `${header}${clipSummaryText(
      selected[0] ?? "Earlier conversation omitted for space.",
      Math.max(0, maxChars - header.length - footer.length),
    )}`;
  }
  return `${body}${footer}`;
}

function pruneToolMessage(
  msg: Message,
  policy: ResolvedContextPolicy,
): { message: Message; pruned: boolean } {
  if (msg.role !== "tool") return { message: msg, pruned: false };
  const maxToolTokens = policy.toolOutputMaxTokens;
  const currentTokens = messageTokens(msg);
  if (currentTokens <= maxToolTokens) return { message: msg, pruned: false };
  const raw = typeof msg.content === "string" ? msg.content : JSON.stringify(msg.content);
  const keepChars = Math.max(64, maxToolTokens * 3);
  if (policy.conversationalToolResults && !msg.isError) {
    const message = previewToolMessage(msg, keepChars);
    return { message, pruned: message !== msg };
  }
  const original =
    msg.content !== null && typeof msg.content === "object" && !Array.isArray(msg.content)
      ? (msg.content as { artifactRef?: unknown })
      : undefined;
  const artifactRef =
    typeof original?.artifactRef === "string" ? original.artifactRef : undefined;
  return {
    message: {
      ...msg,
      content: {
        compacted: true,
        preview: raw.slice(0, keepChars),
        originalLength: raw.length,
        ...(artifactRef ? { artifactRef } : {}),
      },
    },
    pruned: true,
  };
}

function protectedGroupIndexes(
  groups: readonly Message[][],
  keepRecentTurns: number,
  keepRecentTokens: number,
): Set<number> {
  const protectedIdx = new Set<number>();
  let tokens = 0;
  let turns = 0;
  for (let idx = groups.length - 1; idx >= 0; idx -= 1) {
    const group = groups[idx]!;
    protectedIdx.add(idx);
    tokens += groupTokens(group);
    if (isRealTurnBoundary(group)) turns += 1;
    // Always protect at least the current turn. Beyond that, protect the
    // newest token budget. keepRecentTurns remains a small-window floor.
    if (
      turns >= 1 &&
      (tokens >= keepRecentTokens || (tokens >= keepRecentTokens / 2 && turns >= keepRecentTurns))
    ) {
      break;
    }
  }
  return protectedIdx;
}

const RETRIEVAL_TOOL_PATTERN =
  /(?:^|_)(?:read|search|grep|glob|find|list|get|fetch|query|retrieve|browse)(?:_|$)/i;

function isRetrievalTool(toolName: string | undefined): boolean {
  return toolName ? RETRIEVAL_TOOL_PATTERN.test(toolName) : false;
}

function pruneMediaAndReasoning(message: Message): Message {
  if (!("parts" in message) || !message.parts?.length) return message;
  let changed = false;
  const parts = message.parts.map((part) => {
    if (part.type === "image" || part.type === "file") {
      changed = true;
      return {
        type: "text" as const,
        text:
          part.type === "image"
            ? "[image omitted from earlier context]"
            : "[file omitted from earlier context]",
      };
    }
    if (part.type === "reasoning") {
      changed = true;
      return { type: "text" as const, text: "[reasoning omitted]" };
    }
    return part;
  });
  return changed ? { ...message, parts } : message;
}

function applyMaintenance(params: {
  messages: readonly Message[];
  policy: ResolvedContextPolicy;
}): {
  messages: Message[];
  prunedToolOutputs: number;
  tokensBefore: number;
  tokensAfter: number;
} {
  const groups = groupAtomicTurns(params.messages);
  const protectedIdx = protectedGroupIndexes(
    groups,
    params.policy.keepRecentTurns,
    params.policy.keepRecentTokens,
  );
  const tokensBefore = groups.reduce((sum, group) => sum + groupTokens(group), 0);
  let prunedToolOutputs = 0;
  const working = groups.map((group, idx) => {
    if (protectedIdx.has(idx)) return group;
    return group.map((message) => {
      const withMedia = pruneMediaAndReasoning(message);
      if (withMedia.role === "tool" && !isRetrievalTool(withMedia.toolName)) {
        const pruned = pruneToolMessage(withMedia, params.policy);
        if (pruned.pruned) prunedToolOutputs += 1;
        return pruned.message;
      }
      return withMedia;
    });
  });
  const messages = working.flat();
  const tokensAfter = working.reduce((sum, group) => sum + groupTokens(group), 0);
  return { messages, prunedToolOutputs, tokensBefore, tokensAfter };
}

async function applyCompaction(params: {
  runId: string;
  turn: number;
  messages: readonly Message[];
  prefixTokens: number;
  policy: ResolvedContextPolicy;
  limitTokens: number;
  previous?: CompactionRecord;
  executionAdapter?: ExecutionAdapter;
}): Promise<{
  messages: Message[];
  droppedTurns: number;
  prunedToolOutputs: number;
  summary: boolean;
  record?: CompactionRecord;
  tokensAfterMessages: number;
  truncated: boolean;
}> {
  const { policy, limitTokens } = params;
  const groups = groupAtomicTurns(params.messages);
  const protectedIdx = protectedGroupIndexes(
    groups,
    policy.keepRecentTurns,
    policy.keepRecentTokens,
  );

  let prunedToolOutputs = 0;
  const workingGroups = groups.map((group, idx) => {
    if (protectedIdx.has(idx)) return group;
    return group.map((message) => {
      const result = pruneToolMessage(message, policy);
      if (result.pruned) prunedToolOutputs += 1;
      return result.message;
    });
  });

  const totalWorking = workingGroups.reduce((sum, group) => sum + groupTokens(group), 0);
  const budgetForMessages = Math.max(0, limitTokens - params.prefixTokens);

  const evicted: Message[] = [];
  let head = 0;
  let droppedTurns = 0;
  let remaining = totalWorking;

  const evictGroup = (index: number): void => {
    const group = workingGroups[index]!;
    evicted.push(...group);
    remaining -= groupTokens(group);
    if (isRealTurnBoundary(group)) droppedTurns += 1;
  };

  while (
    remaining > budgetForMessages &&
    head < workingGroups.length &&
    !protectedIdx.has(head)
  ) {
    evictGroup(head);
    head += 1;
  }

  // Never evict half a turn. If the budget was reached in the middle of a
  // user/assistant exchange, keep evicting until the next user message starts
  // a fresh turn (or we reach the protected recent window). This keeps every
  // summarized request paired with its outcome.
  if (head > 0 && head < workingGroups.length && !protectedIdx.has(head)) {
    while (
      head < workingGroups.length &&
      !protectedIdx.has(head) &&
      !isRealTurnBoundary(workingGroups[head]!)
    ) {
      evictGroup(head);
      head += 1;
    }
  }

  const keptGroups = workingGroups.slice(head);
  const keptMessages = keptGroups.flat();
  let summaryText: string | Promise<string> | undefined;
  let summary: boolean = false;
  let truncated = false;
  let summarizerFailed = false;
  let record: CompactionRecord | undefined;

  if (evicted.length > 0) {
    const summaryBudget = policy.summaryMaxTokens;
    const fromMessageId = evicted[0]?.id ?? "unknown";
    // Summary messages are synthesized on every build and do not exist in the
    // durable transcript. Always anchor the boundary to a real evicted message
    // so the server can translate it to a transcript sequence.
    const lastRealEvicted = [...evicted]
      .reverse()
      .find((message) => message.role !== "summary");
    const toMessageId =
      lastRealEvicted?.id ?? params.previous?.toMessageId ?? "unknown";
    const sourceHash = hashString(JSON.stringify(evicted));
    const summarize = async (): Promise<string> => {
      if (policy.summarizer) {
        try {
          return await policy.summarizer(evicted, {
            runId: params.runId,
            turn: params.turn,
            fromMessageId,
            toMessageId,
          });
        } catch {
          summarizerFailed = true;
        }
      }
      return defaultSummarizeMessages(evicted, summaryBudget, params.previous?.summary);
    };

    summaryText = params.executionAdapter
      ? params.executionAdapter.executeStep(
          {
            opId: `compact:${params.runId}:${params.turn}:${fromMessageId}:${toMessageId}:${sourceHash}`,
            runId: params.runId,
            turn: params.turn,
            kind: "compaction",
          },
          summarize,
        )
      : summarize();
  }

  const finalize = async (): Promise<{
    messages: Message[];
    droppedTurns: number;
    prunedToolOutputs: number;
    summary: boolean;
    record?: CompactionRecord;
    tokensAfterMessages: number;
    truncated: boolean;
  }> => {
    const resolvedSummary = summaryText !== undefined ? await summaryText : undefined;
    if (resolvedSummary !== undefined) {
      summary = true;
      const lastReal = [...evicted]
        .reverse()
        .find((message) => message.role !== "summary");
      record = {
        summary: resolvedSummary,
        fromMessageId: evicted[0]?.id ?? "unknown",
        toMessageId: lastReal?.id ?? params.previous?.toMessageId ?? "unknown",
        sourceHash: hashString(JSON.stringify(evicted)),
        tokens: estimateTextTokens(resolvedSummary),
        strategy: policy.summarizer && !summarizerFailed ? "custom" : "deterministic",
        createdAtTurn: params.turn,
        summaryVersion: COMPACTION_SUMMARY_VERSION,
      };
    }

    const summaryMessage: Message | undefined =
      resolvedSummary !== undefined
        ? { id: `summary_${hashString(resolvedSummary)}`, role: "summary", content: resolvedSummary }
        : undefined;

    let output = [
      ...(summaryMessage ? [summaryMessage] : []),
      ...keptMessages,
    ];

    // Hard cap: drop oldest unpinned groups, then truncate the largest remaining item.
    let outputTokens = output.reduce((sum, message) => sum + messageTokens(message), 0);
    const latestUserId = [...output].reverse().find((message) => message.role === "user")?.id;
    const protectedIds = new Set<string>(
      [summaryMessage?.id, latestUserId].filter(
        (id): id is string => id !== undefined,
      ),
    );
    while (outputTokens > budgetForMessages && output.length > 1) {
      const dropIdx = output.findIndex((message) => !message.id || !protectedIds.has(message.id));
      if (dropIdx === -1) break;
      const [removed] = output.splice(dropIdx, 1);
      if (removed) outputTokens -= messageTokens(removed);
    }

    for (let attempt = 0; attempt < 12 && outputTokens > budgetForMessages; attempt += 1) {
      const entries = output
        .map((message, index) => ({ message, index, tokens: messageTokens(message) }))
        .sort((a, b) => b.tokens - a.tokens);
      const unprotected = entries.filter(
        (entry) => !entry.message.id || !protectedIds.has(entry.message.id),
      );
      // Prefer dropping unprotected history. If that cannot fit, truncate the
      // protected summary/latest request as an absolute last resort rather than
      // sending an over-window request.
      const largest =
        unprotected[0] && unprotected[0].tokens > 64
          ? unprotected[0]
          : entries[0];
      if (!largest || largest.tokens <= 64) break;
      truncated = true;
      const raw =
        largest.message.role === "tool"
          ? typeof largest.message.content === "string"
            ? largest.message.content
            : JSON.stringify(largest.message.content)
          : largest.message.content;
      const keep = Math.max(64, Math.floor(raw.length / 2));
      const preview = raw.slice(0, keep);
      if (largest.message.role === "tool") {
        output[largest.index] = {
          ...largest.message,
          content: { truncated: true, preview, originalLength: raw.length },
        };
      } else {
        output[largest.index] = {
          ...largest.message,
          content: `${preview}[truncated]`,
        };
      }
      outputTokens = output.reduce((sum, message) => sum + messageTokens(message), 0);
    }

    return {
      messages: output,
      droppedTurns,
      prunedToolOutputs,
      summary,
      ...(record ? { record } : {}),
      tokensAfterMessages: outputTokens,
      truncated,
    };
  };

  return await finalize();
}

export async function buildContextWithCompaction(params: {
  runId: string;
  turn?: number;
  identity: RunIdentity;
  instructions: string;
  messages: readonly Message[];
  authorizedTools: readonly ToolDefinition[];
  limits?: RunLimits;
  compaction?: CompactionConfig;
  context?: ContextPolicy;
  agent?: AgentDefinition;
  modelCapabilities?: ModelCapabilities;
  memory?: MemoryPort;
  knowledge?: KnowledgePort;
  enrichment?: ContextEnrichment;
  compactionRecord?: CompactionRecord;
  executionAdapter?: ExecutionAdapter;
  wrapUp?: boolean;
}): Promise<PreparedContext> {
  const turn = params.turn ?? 0;
  const messages = ensureMessageIds(params.messages);
  const policy = params.agent
    ? resolveContextPolicy(params.agent, params.modelCapabilities)
    : resolveContextPolicy(
        {
          id: "context-only",
          instructions: params.instructions,
          model: { model: "unknown" },
          ...(params.context ? { context: params.context } : {}),
          ...(params.compaction ? { compaction: params.compaction } : {}),
          ...(params.limits ? { limits: params.limits } : {}),
        },
        params.modelCapabilities,
      );

  let enrichment = params.enrichment;
  if (!enrichment && (params.memory || params.knowledge)) {
    const latestUser = [...messages].reverse().find((message): message is Extract<Message, { role: "user" }> => message.role === "user");
    if (latestUser) {
      enrichment = await resolveContextEnrichment({
        runId: params.runId,
        ...(params.agent ? { retrieval: params.agent.retrieval } : {}),
        identity: params.identity,
        queryText: latestUser.content,
        forMessageId: latestUser.id ?? "latest",
        ...(params.memory ? { memory: params.memory } : {}),
        ...(params.knowledge ? { knowledge: params.knowledge } : {}),
      });
    }
  }

  const enrichedMessages = enrichment
    ? (() => {
        const message = enrichmentToMessage(enrichment);
        return message
          ? insertBeforeMessageId(messages, enrichment.forMessageId, message)
          : messages;
      })()
    : messages;

  const instructions = params.wrapUp
    ? `${params.instructions}\n\n[Budget notice] Wrap up now with the best answer you have. Do not call more tools.`
    : params.instructions;

  const tools = normalizeSortedToolSchemas(params.authorizedTools);
  let workingMessages = enrichedMessages;
  if (params.compactionRecord) {
    const boundaryIndex = workingMessages.findIndex(
      (message) => message.id === params.compactionRecord!.toMessageId,
    );
    const rawSummary = params.compactionRecord.summary;
    const framedSummary = rawSummary.includes(SUMMARY_HEADER)
      ? rawSummary
      : `${SUMMARY_HEADER}\n${rawSummary}\n${SUMMARY_FOOTER}`;
    const summaryMessage: Message = {
      id: `summary_${params.compactionRecord.sourceHash}`,
      role: "summary",
      content: framedSummary,
    };
    if (boundaryIndex >= 0) {
      workingMessages = [summaryMessage, ...workingMessages.slice(boundaryIndex + 1)];
    } else if (workingMessages[0]?.role !== "summary") {
      workingMessages = [summaryMessage, ...workingMessages];
    }
  }
  const prefixTokens = estimateTextTokens(instructions) + estimateToolSchemaTokens(tools);
  const tokensBeforeMaintenance = workingMessages.reduce(
    (sum, message) => sum + messageTokens(message),
    0,
  );
  const totalBeforeMaintenance = prefixTokens + tokensBeforeMaintenance;

  let maintenancePrunedToolOutputs = 0;
  let maintenanceTokensAfter: number | undefined;
  let maintained = false;
  if (
    policy.maintenanceAtTokens !== undefined &&
    totalBeforeMaintenance >= policy.maintenanceAtTokens
  ) {
    const maintenance = applyMaintenance({ messages: workingMessages, policy });
    workingMessages = maintenance.messages;
    maintenancePrunedToolOutputs = maintenance.prunedToolOutputs;
    maintenanceTokensAfter = maintenance.tokensAfter;
    maintained =
      maintenance.prunedToolOutputs > 0 ||
      maintenance.tokensAfter < maintenance.tokensBefore;
  }

  const tokensBefore = workingMessages.reduce((sum, message) => sum + messageTokens(message), 0);
  const totalInput = prefixTokens + tokensBefore;
  const usable = policy.usableTokens;
  const baseStats = {
    maintained,
    maintenancePrunedToolOutputs,
    ...(maintained
      ? {
          maintenanceTokensBefore: tokensBeforeMaintenance,
          maintenanceTokensAfter: maintenanceTokensAfter ?? tokensBefore,
        }
      : {}),
    contextWindow: policy.contextWindow,
    effectiveContextWindow: policy.effectiveContextWindow,
    windowSource: policy.source,
    ...(usable !== undefined ? { usableTokens: usable } : {}),
  };

  const trigger: ContextTrigger =
    usable === undefined
      ? "none"
      : totalInput >= (policy.hardCapTokens ?? usable)
        ? "hard_cap"
        : totalInput >= (policy.compactAtTokens ?? usable)
          ? "compact"
          : totalInput >= (policy.backgroundAtTokens ?? usable)
            ? "background"
            : "none";

  if (trigger === "none") {
    return {
      systemInstructions: instructions,
      tools,
      messages: workingMessages,
      estimatedInputTokens: totalInput,
      compactionStats: {
        ...baseStats,
        compacted: maintained,
        droppedTurns: 0,
        prunedToolOutputs: 0,
        tokensBefore: tokensBeforeMaintenance,
        tokensAfter: tokensBefore,
        summary: false,
        truncated: false,
        trigger,
        ...(usable !== undefined ? { usageRatio: totalInput / usable } : {}),
      },
      policy,
    };
  }

  const limitTokens =
    policy.postCompactTargetTokens ??
    (trigger === "hard_cap"
      ? (policy.hardCapTokens ?? usable!)
      : (policy.compactAtTokens ?? usable!));

  const compacted = await applyCompaction({
    runId: params.runId,
    turn,
    messages: workingMessages,
    prefixTokens,
    policy,
    limitTokens,
    ...(params.compactionRecord ? { previous: params.compactionRecord } : {}),
    ...(params.executionAdapter ? { executionAdapter: params.executionAdapter } : {}),
  });

  const estimatedInputTokens = prefixTokens + compacted.tokensAfterMessages;
  return {
    systemInstructions: instructions,
    tools,
    messages: compacted.messages,
    estimatedInputTokens,
    compactionStats: {
      ...baseStats,
      compacted:
        maintained ||
        compacted.droppedTurns > 0 ||
        compacted.prunedToolOutputs > 0 ||
        compacted.summary,
      droppedTurns: compacted.droppedTurns,
      prunedToolOutputs: compacted.prunedToolOutputs,
      tokensBefore: tokensBeforeMaintenance,
      tokensAfter: compacted.tokensAfterMessages,
      summary: compacted.summary,
      ...(compacted.record
        ? {
            strategy:
              compacted.record.strategy === "custom"
                ? ("llm" as const)
                : ("deterministic-fallback" as const),
          }
        : {}),
      truncated: compacted.truncated,
      trigger,
      ...(usable !== undefined ? { usageRatio: estimatedInputTokens / usable } : {}),
    },
    policy,
    ...(compacted.record ? { compaction: compacted.record } : {}),
  };
}
