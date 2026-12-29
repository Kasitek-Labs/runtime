import {
  ContextBudgetExceededError,
  type AgentDefinition,
  type JsonValue,
  type Message,
  type ModelCapabilities,
  type ModelConfig,
  type ModelRequest,
  type ResponseFormat,
  type ToolDefinition,
  type ToolSchemaEntry,
} from "../contracts/index.js";
import {
  accountGatewayRequest,
  measureRequestBytes,
  measureSerializedRequestBytes,
  toGatewayMessages,
  toGatewayTools,
} from "./accounting.js";
import {
  estimateMessageTokens,
  estimateTextTokens,
  estimateToolSchemaTokens,
  groupAtomicTurns,
  insertBeforeMessageId,
} from "./context-engine.js";
import {
  resolveContextPolicy,
  type ContextLimitSource,
  type ResolvedContextPolicy,
} from "./policy.js";
import { previewToolMessage } from "./tool-preview.js";
import { projectToolSchemaCached } from "./tool-projection.js";

export interface ModelRequestBudget {
  version: 1;
  /** Effective hard input-token limit applied to this request. */
  limit: number;
  estimatedInputTokens: number;
  toolTokens: number;
  activeTools: number;
  evictedTools: number;
  limitSource?: ContextLimitSource;
  accounting?: "nexus-v1" | "estimate";
  requestBytes?: number;
  maxRequestBytes?: number;
  inputTokensBefore?: number;
  softTargetTokens?: number;
  candidateTools?: number;
  evictedToolNames?: readonly string[];
  evictionReasons?: readonly string[];
  auxiliary?: boolean;
  recovery?: "none" | "rebuilt" | "failed";
  requiredTooLarge?: boolean;
}

export interface RecoveryPlan {
  attempt: number;
  reducedLimitTokens?: number;
  reducedRequestBytes?: number;
  reason?: string;
}

export interface PlanModelRequestParams {
  agent: AgentDefinition;
  /** Selected model config for this call (after prepareStep/fallback selection). */
  model: ModelConfig;
  /** Provider capabilities resolved for the actual route. */
  modelCapabilities?: ModelCapabilities;
  instructions: string;
  messages: readonly Message[];
  tools: readonly ToolSchemaEntry[];
  /** Extra required tool names for this step. */
  requiredToolNames?: readonly string[];
  /** Atomic groups of tool names; every name in a group is required. */
  requiredToolGroups?: readonly (readonly string[])[];
  /** Names of tools that are always essential (default: direct agent tools). */
  essentialToolNames?: readonly string[];
  /**
   * Higher values mean more important to keep. Runtime supplies actual
   * invocation and load recency for catalog tools; ties break by name.
   */
  toolPriority?: ReadonlyMap<string, number>;
  /** Optional message ids (enrichment) that may be dropped before history. */
  optionalMessageIds?: readonly string[];
  enrichment?: {
    forMessageId: string;
    message?: Message;
  };
  wrapUp?: boolean;
  auxiliary?: boolean;
  temperature?: number;
  maxOutputTokens?: number;
  reasoningEffort?: string;
  toolChoice?: "auto" | "none" | "required";
  responseFormat?: ResponseFormat;
  cachedContent?: string;
  streaming?: boolean;
  /** Exact side-effect-free serialization of the outbound provider body. */
  prepareRequest?: (request: ModelRequest) => { body: string } | undefined;
  recovery?: RecoveryPlan;
  onBudget?: (diagnostic: ModelRequestBudget) => void;
}

export interface PlannedModelRequest {
  request: ModelRequest;
  systemInstructions: string;
  messages: Message[];
  tools: ToolSchemaEntry[];
  estimate: {
    limit: number;
    limitSource: ContextLimitSource;
    accounting: "nexus-v1" | "estimate";
    estimatedInputTokens: number;
    toolTokens: number;
    activeTools: number;
    evictedTools: number;
    candidateTools: number;
    evictedToolNames: readonly string[];
    evictionReasons: readonly string[];
    requestBytes?: number;
    maxRequestBytes?: number;
    inputTokensBefore?: number;
    softTargetTokens?: number;
  };
  policy: ResolvedContextPolicy;
  budget: ModelRequestBudget;
  truncated: boolean;
  prunedToolOutputs: number;
  droppedTurns: number;
  droppedOptionalMessages: number;
}

const SUMMARY = "[truncated]";

function isOptionalEnrichmentMessage(message: Message, optionalIds: ReadonlySet<string>): boolean {
  if (message.id && optionalIds.has(message.id)) return true;
  return (
    typeof message.id === "string" &&
    (message.id.startsWith("ctx_") || message.id.startsWith("managed_memory_"))
  );
}

function rawMessageText(message: Message): string {
  if (message.role === "tool") {
    return typeof message.content === "string" ? message.content : JSON.stringify(message.content);
  }
  return message.content;
}

function truncateToolMessageContent(content: JsonValue, keepChars: number): { content: JsonValue; originalLength: number } {
  const raw = typeof content === "string" ? content : JSON.stringify(content);
  const originalLength = raw.length;
  const preview = raw.slice(0, Math.max(1, keepChars));
  const preserved =
    content !== null && typeof content === "object" && !Array.isArray(content)
      ? (content as Record<string, JsonValue>)
      : undefined;
  const artifactRef = preserved?.artifactRef;
  const continuationToken = preserved?.continuationToken ?? preserved?.nextCursor;
  return {
    originalLength,
    content: {
      truncated: true,
      preview,
      originalLength,
      ...(typeof artifactRef === "string" ? { artifactRef } : {}),
      ...(typeof continuationToken === "string" ? { continuationToken } : {}),
    },
  };
}

function truncateMessage(message: Message, keepChars: number, chat?: boolean): Message {
  if (message.role === "tool") {
    if (chat && !message.isError) return previewToolMessage(message, keepChars);
    const { content } = truncateToolMessageContent(message.content, keepChars);
    return { ...message, content };
  }
  const raw = message.content;
  if (raw.length <= keepChars) return message;
  const kept = `${raw.slice(0, Math.max(1, keepChars))}${SUMMARY}`;
  const next: Message = { ...message, content: kept };
  if ("parts" in message && message.parts?.length) {
    // Media and reasoning in a truncated message would still consume budget.
    return {
      ...next,
      parts: message.parts
        .filter((part) => part.type === "text")
        .map((part) => (part.type === "text" ? { type: "text" as const, text: part.text } : part)),
    };
  }
  return next;
}

function messageHasMediaOrReasoning(message: Message): boolean {
  return Boolean(
    "parts" in message &&
      message.parts?.some((part) => part.type === "image" || part.type === "file" || part.type === "reasoning"),
  );
}

function stripMediaAndReasoning(message: Message): Message {
  if (!("parts" in message) || !message.parts?.length) return message;
  let changed = false;
  const parts = message.parts.map((part) => {
    if (part.type === "image") {
      changed = true;
      return { type: "text" as const, text: "[image omitted from earlier context]" };
    }
    if (part.type === "file") {
      changed = true;
      return { type: "text" as const, text: "[file omitted from earlier context]" };
    }
    if (part.type === "reasoning") {
      changed = true;
      return { type: "text" as const, text: "[reasoning omitted]" };
    }
    return part;
  });
  return changed ? { ...message, parts } : message;
}

function lowerBoundTextChars(message: Message): number {
  if (message.role === "user" && message.id && message.id.startsWith("tuning_")) return 1;
  return 1;
}

export function planModelRequest(params: PlanModelRequestParams): PlannedModelRequest {
  // Limits come from the selected route model (after prepareStep/fallback),
  // not necessarily the original agent model.
  const effectiveAgent: AgentDefinition = { ...params.agent, model: params.model };
  const policy = resolveContextPolicy(effectiveAgent, params.modelCapabilities);
  const routeAccounting = policy.inputAccounting === "nexus-v1" ? "nexus-v1" : "estimate";
  const baseHardLimit = Math.max(1, Math.floor(policy.inputLimitTokens ?? policy.usableTokens ?? 1));
  const reducedLimit = params.recovery?.reducedLimitTokens;
  const hardLimit =
    reducedLimit !== undefined && Number.isFinite(reducedLimit)
      ? Math.max(1, Math.min(baseHardLimit, Math.floor(reducedLimit)))
      : baseHardLimit;
  const baseByteLimit =
    policy.maxRequestBytes !== undefined
      ? Math.max(1, policy.maxRequestBytes - policy.byteSafetyMargin)
      : undefined;
  const reducedBytes = params.recovery?.reducedRequestBytes;
  const byteLimit =
    baseByteLimit !== undefined && reducedBytes !== undefined && Number.isFinite(reducedBytes)
      ? Math.max(1, Math.min(baseByteLimit, Math.floor(reducedBytes)))
      : baseByteLimit;
  const maxTools = policy.maxTools;
  const maxMessages = policy.maxMessages;
  const limitSource: ContextLimitSource =
    reducedLimit !== undefined ? "gateway" : policy.limitSource;
  const softTargetTokens =
    policy.requestPlanning === "legacy"
      ? hardLimit
      : Math.max(1, Math.min(hardLimit, Math.floor(hardLimit * policy.softTargetRatio)));

  const diagnostics: {
    evictedToolNames: string[];
    evictionReasons: string[];
  } = { evictedToolNames: [], evictionReasons: [] };

  const authorizedByName = new Map<string, ToolSchemaEntry>();
  for (const tool of params.tools) {
    if (!authorizedByName.has(tool.name)) authorizedByName.set(tool.name, tool);
  }
  const requiredDiscoveryNames = new Set<string>();
  for (const name of params.requiredToolNames ?? []) requiredDiscoveryNames.add(name);
  for (const group of params.requiredToolGroups ?? []) {
    for (const name of group) requiredDiscoveryNames.add(name);
  }
  const requiredNames = new Set<string>();
  for (const tool of params.tools) {
    // Built-in discovery, explicitly required step tools and declared
    // essentials are protected; other authorized schemas are optional and may
    // be evicted by relevance, recency, cost and route ceilings.
    const essential =
      params.essentialToolNames?.includes(tool.name) ||
      requiredDiscoveryNames.has(tool.name) ||
      tool.name === "search_tools";
    if (essential) requiredNames.add(tool.name);
  }
  for (const name of params.requiredToolNames ?? []) {
    if (authorizedByName.has(name)) requiredNames.add(name);
  }
  for (const group of params.requiredToolGroups ?? []) {
    for (const name of group) {
      if (authorizedByName.has(name)) requiredNames.add(name);
    }
  }
  for (const name of params.essentialToolNames ?? []) {
    if (authorizedByName.has(name)) requiredNames.add(name);
  }

  const workingInstructions = params.instructions;
  const projectedCache = new Map<string, ToolSchemaEntry>();
  const project = (tool: ToolSchemaEntry): ToolSchemaEntry => {
    const cached = projectedCache.get(tool.name);
    if (cached) return cached;
    const projected = projectToolSchemaCached(tool, params.model.provider ?? "default");
    const entry: ToolSchemaEntry = {
      name: projected.name,
      description: projected.description,
      inputSchema: projected.inputSchema,
    };
    projectedCache.set(tool.name, entry);
    return entry;
  };

  const sortedCandidateEntries = [...authorizedByName.values()].sort((a, b) =>
    a.name.localeCompare(b.name),
  );
  const candidateTools = sortedCandidateEntries.length;
  const initialTokensBefore =
    routeAccounting === "nexus-v1"
      ? accountGatewayRequest({
          systemInstructions: workingInstructions,
          messages: params.messages,
          tools: sortedCandidateEntries.map(project),
        }).estimatedInputTokens
      : estimateTextTokens(workingInstructions) +
        estimateToolSchemaTokens(sortedCandidateEntries.map(project)) +
        params.messages.reduce((sum, message) => sum + estimateMessageTokens(message), 0);

  // Tool selection: required tools always stay; optional catalog tools are
  // evicted from least important (recency/priority) to most important.
  const optionalCandidates = sortedCandidateEntries
    .filter((tool) => !requiredNames.has(tool.name))
    .sort((left, right) => {
      const lp = params.toolPriority?.get(left.name) ?? 0;
      const rp = params.toolPriority?.get(right.name) ?? 0;
      if (lp !== rp) return lp - rp;
      return left.name.localeCompare(right.name);
    });
  let activeNames = new Set(sortedCandidateEntries.map((tool) => tool.name));
  const evictOptional = (reason: string): boolean => {
    const victim = optionalCandidates.find((tool) => activeNames.has(tool.name));
    if (!victim) return false;
    activeNames.delete(victim.name);
    diagnostics.evictedToolNames.push(victim.name);
    diagnostics.evictionReasons.push(reason);
    return true;
  };

  const activeSchemas = (): ToolSchemaEntry[] =>
    sortedCandidateEntries
      .filter((tool) => activeNames.has(tool.name))
      .map(project);
  const requiredSchemas = (): ToolSchemaEntry[] =>
    sortedCandidateEntries
      .filter((tool) => requiredNames.has(tool.name) && activeNames.has(tool.name))
      .map(project);

  let workingMessages = structuredClone([...params.messages]);
  const optionalIds = new Set(params.optionalMessageIds ?? []);
  if (params.enrichment?.forMessageId) {
    optionalIds.add(`ctx_${params.enrichment.forMessageId}`);
  }
  const requestBase = (
    instructions: string,
    messages: readonly Message[],
    tools: readonly ToolSchemaEntry[],
  ): ModelRequest => ({
    ...(params.model.provider !== undefined ? { provider: params.model.provider } : {}),
    model: params.model.model,
    systemInstructions: instructions,
    messages,
    tools,
    ...(params.toolChoice !== undefined ? { toolChoice: params.toolChoice } : {}),
    ...(params.temperature !== undefined
      ? { temperature: params.temperature }
      : params.model.temperature !== undefined
        ? { temperature: params.model.temperature }
        : {}),
    ...(params.maxOutputTokens !== undefined
      ? { maxOutputTokens: params.maxOutputTokens }
      : params.model.maxOutputTokens !== undefined
        ? { maxOutputTokens: params.model.maxOutputTokens }
        : {}),
    ...(params.reasoningEffort !== undefined
      ? { reasoningEffort: params.reasoningEffort }
      : params.model.reasoningEffort !== undefined
        ? { reasoningEffort: params.model.reasoningEffort }
        : {}),
    ...(params.responseFormat !== undefined ? { responseFormat: params.responseFormat } : {}),
    ...(params.cachedContent !== undefined
      ? { cachedContent: params.cachedContent }
      : params.model.cachedContent !== undefined
        ? { cachedContent: params.model.cachedContent }
        : {}),
    cache: true,
  });

  function measure(
    tools: readonly ToolSchemaEntry[],
    messages: readonly Message[],
    includeBytes: boolean,
  ): { tokens: number; toolTokens: number; requestBytes?: number } {
    if (routeAccounting === "nexus-v1") {
      const accounting = accountGatewayRequest({
        systemInstructions: workingInstructions,
        messages,
        tools,
      });
      const withoutTools = accountGatewayRequest({
        systemInstructions: workingInstructions,
        messages,
        tools: [],
      });
      const toolTokens = Math.max(0, accounting.estimatedInputTokens - withoutTools.estimatedInputTokens);
      let requestBytes: number | undefined;
      if (includeBytes) {
        const prepared = params.prepareRequest?.(
          requestBase(workingInstructions, messages, tools),
        );
        if (prepared) {
          requestBytes = measureSerializedRequestBytes(prepared.body);
        } else {
          const wireMessages = toGatewayMessages(workingInstructions, messages);
          const wireTools = tools.length > 0 ? toGatewayTools(tools) : undefined;
          requestBytes = measureRequestBytes({
            model: params.model.model,
            messages: wireMessages,
            stream: params.streaming ?? true,
            ...(wireTools ? { tools: wireTools } : {}),
          });
        }
      }
      return {
        tokens: accounting.estimatedInputTokens,
        toolTokens,
        ...(requestBytes !== undefined ? { requestBytes } : {}),
      };
    }
    const instructionTokens = estimateTextTokens(workingInstructions);
    const toolTokens = estimateToolSchemaTokens(tools);
    const messageTokens = messages.reduce((sum, message) => sum + estimateMessageTokens(message), 0);
    let requestBytes: number | undefined;
    if (includeBytes) {
      const prepared = params.prepareRequest?.(requestBase(workingInstructions, messages, tools));
      if (prepared) {
        requestBytes = measureSerializedRequestBytes(prepared.body);
      } else {
        const wireMessages = toGatewayMessages(workingInstructions, messages);
        const wireTools = tools.length > 0 ? toGatewayTools(tools) : undefined;
        requestBytes = measureRequestBytes({
          model: params.model.model,
          messages: wireMessages,
          stream: params.streaming ?? true,
          ...(wireTools ? { tools: wireTools } : {}),
        });
      }
    }
    return {
      tokens: instructionTokens + toolTokens + messageTokens,
      toolTokens,
      ...(requestBytes !== undefined ? { requestBytes } : {}),
    };
  }

  const messageCountForWire = (messages: readonly Message[]): number =>
    messages.length + 1; // system instructions are the first wire message.

  const exceeds = (
    metrics: { tokens: number; requestBytes?: number },
    limit: number,
  ): boolean =>
    metrics.tokens > limit ||
    (byteLimit !== undefined &&
      metrics.requestBytes !== undefined &&
      metrics.requestBytes > byteLimit);

  const emitDiagnostic = (
    options: {
      requiredTooLarge?: boolean;
      recovery?: "none" | "rebuilt" | "failed";
      activeTools?: number;
      tokens?: number;
      toolTokens?: number;
    } = {},
  ): ModelRequestBudget => {
    const schemas = activeSchemas();
    const metrics = measure(schemas, workingMessages, true);
    const budget: ModelRequestBudget = {
      version: 1,
      limit: hardLimit,
      estimatedInputTokens: options.tokens ?? metrics.tokens,
      toolTokens: options.toolTokens ?? metrics.toolTokens,
      activeTools: options.activeTools ?? schemas.length,
      evictedTools: diagnostics.evictedToolNames.length,
      limitSource,
      accounting: routeAccounting,
      inputTokensBefore: initialTokensBefore,
      softTargetTokens,
      candidateTools,
      evictedToolNames: [...diagnostics.evictedToolNames],
      evictionReasons: [...diagnostics.evictionReasons],
      ...(metrics.requestBytes !== undefined ? { requestBytes: metrics.requestBytes } : {}),
      ...(byteLimit !== undefined
        ? { maxRequestBytes: policy.maxRequestBytes }
        : {}),
      ...(params.auxiliary ? { auxiliary: true } : {}),
      ...(options.recovery !== undefined ? { recovery: options.recovery } : {}),
      ...(options.requiredTooLarge ? { requiredTooLarge: true } : {}),
    };
    params.onBudget?.(budget);
    return budget;
  };

  const fail = (
    message: string,
    options: {
      tokens?: number;
      toolTokens?: number;
      activeTools?: number;
      evictionReason?: string;
    } = {},
  ): never => {
    if (options.evictionReason) {
      diagnostics.evictionReasons.push(options.evictionReason);
    }
    const budget = emitDiagnostic({
      requiredTooLarge: true,
      recovery: params.recovery ? "failed" : "none",
      ...(options.tokens !== undefined ? { tokens: options.tokens } : {}),
      ...(options.toolTokens !== undefined ? { toolTokens: options.toolTokens } : {}),
      ...(options.activeTools !== undefined ? { activeTools: options.activeTools } : {}),
    });
    throw new ContextBudgetExceededError(message, {
      limit: hardLimit,
      estimatedInputTokens: budget.estimatedInputTokens,
      toolTokens: budget.toolTokens,
      ...(policy.maxRequestBytes !== undefined ? { maxRequestBytes: policy.maxRequestBytes } : {}),
      ...(budget.requestBytes !== undefined ? { requestBytes: budget.requestBytes } : {}),
      requiredTools: [...requiredNames],
      recovery: params.recovery ? "failed" : "none",
    });
  };

  // Required schemas alone must fit every hard ceiling.
  if (maxTools !== undefined && requiredSchemas().length > maxTools) {
    fail(
      `Required tool schemas (${requiredSchemas().length}) exceed the route tool limit (${maxTools})`,
      { evictionReason: "required-tools-exceed-tool-count" },
    );
  }
  {
    const fixed = measure(requiredSchemas(), [], true);
    if (exceeds(fixed, hardLimit) || (maxMessages !== undefined && maxMessages < 1)) {
      fail(
        `Required instructions and tool schemas exceed the input budget (${hardLimit} tokens)` +
          (byteLimit !== undefined && fixed.requestBytes !== undefined
            ? ` or ${byteLimit} request bytes`
            : ""),
        { tokens: fixed.tokens, toolTokens: fixed.toolTokens, activeTools: requiredSchemas().length },
      );
    }
  }

  const latestUserIndex = (): number => {
    for (let index = workingMessages.length - 1; index >= 0; index -= 1) {
      const message = workingMessages[index]!;
      if (message.role === "user" && !isOptionalEnrichmentMessage(message, optionalIds)) {
        return index;
      }
    }
    return -1;
  };

  const protectedGroup = (group: readonly Message[]): boolean =>
    group.some((message) => message.role === "system");

  const dropOldestUnprotectedGroup = (): boolean => {
    const latestIndex = latestUserIndex();
    const groups = groupAtomicTurns(workingMessages);
    let offset = 0;
    for (let index = 0; index < groups.length; index += 1) {
      const group = groups[index]!;
      const start = offset;
      offset += group.length;
      // Protect every group from the latest user message onward (the current
      // task and its tool-call/result cycle).
      if (latestIndex >= 0 && start >= latestIndex) break;
      if (protectedGroup(group)) continue;
      workingMessages = groups.filter((_, idx) => idx !== index).flat();
      droppedTurns += 1;
      diagnostics.evictionReasons.push("history-compaction");
      return true;
    }
    return false;
  };

  // 1. Remove optional schemas while over the soft target, byte ceiling or
  // tool-count ceiling. Required schemas are never evicted.
  for (;;) {
    const schemas = activeSchemas();
    if (maxTools !== undefined && schemas.length > maxTools) {
      if (!evictOptional("tool-count")) {
        // Required count was checked above.
        break;
      }
      continue;
    }
    const metrics = measure(schemas, workingMessages, true);
    if (exceeds(metrics, softTargetTokens)) {
      const reason =
        byteLimit !== undefined &&
        metrics.requestBytes !== undefined &&
        metrics.requestBytes > byteLimit
          ? "request-bytes"
          : "token-budget";
      if (!evictOptional(reason)) break;
      continue;
    }
    break;
  }

  // Helper to drop optional content in the documented order.
  let droppedOptionalMessages = 0;
  let prunedToolOutputs = 0;
  let droppedTurns = 0;
  let truncated = false;

  // Remove optional enrichment messages first when needed.
  const dropOptionalEnrichment = (): boolean => {
    const next = workingMessages.filter(
      (message) => !isOptionalEnrichmentMessage(message, optionalIds),
    );
    if (next.length === workingMessages.length) return false;
    workingMessages = next;
    droppedOptionalMessages += 1;
    diagnostics.evictionReasons.push("optional-enrichment");
    return true;
  };

  // Reduce oversized tool results while preserving identifiers and
  // continuation tokens. Current user task and atomic tool pairs stay.
  const pruneOversizedResults = (): boolean => {
    let changed = false;
    const maxToolTokens = policy.toolOutputMaxTokens;
    const currentCycleStart = latestUserIndex();
    workingMessages = workingMessages.map((message, messageIndex) => {
      if (message.role !== "tool") return message;
      // Never rewrite the current turn's tool pairs (the latest user cycle).
      if (currentCycleStart >= 0 && messageIndex >= currentCycleStart) return message;
      if (estimateMessageTokens(message) <= maxToolTokens) return message;
      const raw = rawMessageText(message);
      const keepChars = Math.max(64, maxToolTokens * 3);
      if (raw.length <= keepChars) return message;
      const reduced = truncateMessage(message, keepChars, policy.conversationalToolResults);
      if (rawMessageText(reduced).length >= raw.length) return message;
      changed = true;
      prunedToolOutputs += 1;
      return reduced;
    });
    if (changed) diagnostics.evictionReasons.push("oversized-tool-result");
    return changed;
  };

  // 2. Reduce oversized results and optional retrieval/memory, then compact
  // older atomic turns until the request fits the soft target or no optional
  // content remains. Byte ceilings are always hard.
  for (let guard = 0; guard < 10_000; guard += 1) {
    const schemas = activeSchemas();
    const metrics = measure(schemas, workingMessages, true);
    const overMessageCount = maxMessages !== undefined && messageCountForWire(workingMessages) > maxMessages;
    const overByte = byteLimit !== undefined && metrics.requestBytes !== undefined && metrics.requestBytes > byteLimit;
    const overTokensTarget = metrics.tokens > softTargetTokens;
    if (!overTokensTarget && !overByte && !overMessageCount) break;

    // Schema pressure in step 1 can stop leaving optional schemas that still
    // exceed a soft target; nothing else would remove them here.
    if (overTokensTarget || overByte) {
      if (evictOptional(overByte ? "request-bytes" : "token-budget")) continue;
    }

    // Strip media/reasoning from history before dropping whole groups.
    const mediaIdx = workingMessages.findIndex(
      (message) => !protectedGroup([message]) && messageHasMediaOrReasoning(message),
    );
    if (mediaIdx >= 0) {
      workingMessages = workingMessages.map((message, index) =>
        index === mediaIdx ? stripMediaAndReasoning(message) : message,
      );
      diagnostics.evictionReasons.push("history-media-pruned");
      continue;
    }
    if (dropOptionalEnrichment()) continue;
    if (!overMessageCount && pruneOversizedResults()) continue;

    // Schema eviction (step 1) already exhausted optional tools, so remaining
    // overage comes from messages. Soft targets stop at the current task; a
    // hard overage keeps compacting.
    if (dropOldestUnprotectedGroup()) continue;
    break;
  }

  // 3. Last resort: reduce oversized message content so required content fits
  // the hard token and byte ceilings. Instructions and schemas are never
  // weakened; a request that still cannot fit yields a typed diagnostic.
  const irreducible = new Set<Message>();
  for (let iteration = 0; iteration < 80; iteration += 1) {
    const schemas = activeSchemas();
    const metrics = measure(schemas, workingMessages, true);
    const overHard = exceeds(metrics, hardLimit);
    const overMessages = maxMessages !== undefined && messageCountForWire(workingMessages) > maxMessages;
    if (!overHard && !overMessages) break;
    if (overMessages) {
      // Dropping groups was already attempted; if protected groups alone
      // exceed maxMessages the request is irreducibly too large.
      if (!dropOldestUnprotectedGroup()) {
        fail(
          `Required messages (${messageCountForWire(workingMessages)}) exceed the route message limit (${maxMessages ?? 0})`,
          {
            tokens: metrics.tokens,
            toolTokens: metrics.toolTokens,
            activeTools: schemas.length,
            evictionReason: "required-messages-exceed-max-messages",
          },
        );
      }
      continue;
    }

    // Reduce the largest message that still has room. The latest user task is
    // truncated only after every other message is minimal, matching legacy
    // hard-cap behavior for a single oversized request.
    const latestUserPosition = latestUserIndex();
    const candidates = workingMessages
      .map((message, index) => ({
        message,
        index,
        tokens: estimateMessageTokens(message),
        text: rawMessageText(message).length,
        min: lowerBoundTextChars(message),
        isCurrentTask: index === latestUserPosition,
      }))
      .filter((entry) => entry.message.role !== "system" && !irreducible.has(entry.message))
      .sort((left, right) => right.tokens - left.tokens);
    const target =
      candidates.find(
        (entry) =>
          !entry.isCurrentTask && entry.text > entry.min && entry.text > 96,
      ) ?? candidates.find((entry) => entry.text > entry.min && entry.text > 96);
    if (!target) break;
    const keep = Math.max(target.min, Math.floor(target.text / 2));
    const reduced = truncateMessage(target.message, keep, policy.conversationalToolResults);
    if (rawMessageText(reduced).length >= target.text) {
      irreducible.add(target.message);
      continue;
    }
    workingMessages[target.index] = reduced;
    truncated = true;
    diagnostics.evictionReasons.push("message-truncated");
  }

  // Final validation against all hard ceilings.
  {
    const schemas = activeSchemas();
    const metrics = measure(schemas, workingMessages, true);
    if (maxTools !== undefined && schemas.length > maxTools) {
      fail(`Active tool schemas (${schemas.length}) exceed the route tool limit (${maxTools})`, {
        tokens: metrics.tokens,
        toolTokens: metrics.toolTokens,
        activeTools: schemas.length,
        evictionReason: "required-tools-exceed-tool-count",
      });
    }
    if (exceeds(metrics, hardLimit)) {
      fail(
        `Required request content cannot fit the input budget (${hardLimit} tokens)` +
          (byteLimit !== undefined && metrics.requestBytes !== undefined
            ? ` or ${byteLimit} request bytes`
            : ""),
        {
          tokens: metrics.tokens,
          toolTokens: metrics.toolTokens,
          activeTools: schemas.length,
        },
      );
    }
    if (maxMessages !== undefined && messageCountForWire(workingMessages) > maxMessages) {
      fail(
        `Required messages (${messageCountForWire(workingMessages)}) exceed the route message limit (${maxMessages})`,
        {
          tokens: metrics.tokens,
          toolTokens: metrics.toolTokens,
          activeTools: schemas.length,
          evictionReason: "required-messages-exceed-max-messages",
        },
      );
    }
  }

  const finalTools = activeSchemas();
  const finalMetrics = measure(finalTools, workingMessages, true);
  const finalMessages = structuredClone(workingMessages);
  const request = requestBase(workingInstructions, finalMessages, finalTools);
  const budget = {
    version: 1 as const,
    limit: hardLimit,
    estimatedInputTokens: finalMetrics.tokens,
    toolTokens: finalMetrics.toolTokens,
    activeTools: finalTools.length,
    evictedTools: diagnostics.evictedToolNames.length,
    limitSource,
    accounting: routeAccounting,
    inputTokensBefore: initialTokensBefore,
    softTargetTokens,
    candidateTools,
    evictedToolNames: [...diagnostics.evictedToolNames],
    evictionReasons: [...diagnostics.evictionReasons],
    ...(finalMetrics.requestBytes !== undefined ? { requestBytes: finalMetrics.requestBytes } : {}),
    ...(byteLimit !== undefined ? { maxRequestBytes: policy.maxRequestBytes } : {}),
    ...(params.auxiliary ? { auxiliary: true } : {}),
    ...(params.recovery
      ? { recovery: params.recovery.attempt > 0 ? ("rebuilt" as const) : ("none" as const) }
      : {}),
  } satisfies ModelRequestBudget;
  params.onBudget?.(budget);

  return {
    request,
    systemInstructions: workingInstructions,
    messages: finalMessages,
    tools: finalTools,
    estimate: {
      limit: hardLimit,
      limitSource,
      accounting: routeAccounting,
      estimatedInputTokens: finalMetrics.tokens,
      toolTokens: finalMetrics.toolTokens,
      activeTools: finalTools.length,
      evictedTools: diagnostics.evictedToolNames.length,
      candidateTools,
      evictedToolNames: [...diagnostics.evictedToolNames],
      evictionReasons: [...diagnostics.evictionReasons],
      ...(finalMetrics.requestBytes !== undefined
        ? { requestBytes: finalMetrics.requestBytes }
        : {}),
      ...(byteLimit !== undefined ? { maxRequestBytes: policy.maxRequestBytes } : {}),
      inputTokensBefore: initialTokensBefore,
      softTargetTokens,
    },
    policy,
    budget,
    truncated,
    prunedToolOutputs,
    droppedTurns,
    droppedOptionalMessages,
  };
}

export interface AuxiliaryPlanParams
  extends Omit<
    PlanModelRequestParams,
    "auxiliary" | "tools" | "messages" | "instructions"
  > {
  instructions: string;
  messages: readonly Message[];
  tools?: readonly ToolSchemaEntry[];
}

/**
 * Plan an auxiliary call (title, summary, etc.) against the same hard route
 * limits. Auxiliary requests carry no tool schemas by default.
 */
export function planAuxiliaryModelRequest(params: AuxiliaryPlanParams): PlannedModelRequest {
  return planModelRequest({
    ...params,
    tools: params.tools ?? [],
    auxiliary: true,
  });
}

export function messagesWithEnrichment(
  messages: readonly Message[],
  enrichment: { forMessageId: string; message?: Message },
): Message[] {
  if (!enrichment.message) return [...messages];
  return insertBeforeMessageId(messages, enrichment.forMessageId, enrichment.message);
}
