import {
  HandoffLoopError,
  PolicyViolationError,
  RuntimeError,
  ValidationError,
  createInitialRunState,
  isTerminalStatus,
  transitionRunStatus,
  type AgentDefinition,
  type DelegationPort,
  type ExecutionAdapter,
  type FollowUpResult,
  type JsonObject,
  type JsonValue,
  type LimitReason,
  type PauseReason,
  type RunFinishReason,
  type KnowledgePort,
  type ManagedMemoryPort,
  type MemoryPort,
  type Message,
  type ModelProviderPort,
  type RunEvent,
  type RunIdentity,
  type RunInput,
  type RunOutcome,
  type RunSource,
  type RunState,
  type RunStatus,
  type HandoffRequest,
  type SteerResult,
  type TelemetrySink,
  type TelemetrySpan,
  type ToolCallRequest,
  type ToolDefinition,
  type ToolApprovalDecision,
  type ToolEventProvenance,
  type ToolEventSource,
  type ApprovalStore,
  type ApprovalReviewer,
  type UsageMetrics,
  systemRunSource,
  EVENT_SCHEMA_VERSION,
} from "../contracts/index.js";
import { plainMcpText } from "../contracts/mcp-content.js";
import { previewToolMessage } from "../context/tool-preview.js";
import { computeCostUsd, createSecretRedactor, type SecretRedactor } from "../policy/index.js";
import { authorizeTool } from "../policy/policy-engine.js";
import {
  resolveContextPolicy,
  type ResolvedContextPolicy,
} from "../context/policy.js";
import {
  estimateMessageTokens,
  estimateTextTokens,
  estimateToolSchemaTokens,
} from "../context/context-engine.js";
import { accountGatewayRequest } from "../context/accounting.js";
import { projectToolSchemaCached } from "../context/tool-projection.js";
import { buildSteerOpId } from "./op-id.js";
import { buildHandoffInput } from "./handoff-context.js";
import { assertAgentCompatible, migrateRunState } from "./state.js";
import { createToolSearchTool } from "./tool-search.js";

export class SteerInterruptSignal extends Error {
  constructor() {
    super("Step interrupted by steering");
    this.name = "SteerInterruptSignal";
  }
}

export interface RunSession {
  readonly runId: string;
  readonly agent: AgentDefinition;
  readonly identity: RunIdentity;
  readonly model: ModelProviderPort;
  readonly executionAdapter: ExecutionAdapter;
  readonly memory?: MemoryPort;
  readonly managedMemory?: ManagedMemoryPort;
  readonly knowledge?: KnowledgePort;
  readonly telemetry?: TelemetrySink;
  readonly redactor: SecretRedactor;
  readonly contextPolicy: ResolvedContextPolicy;
  readonly deps?: unknown;
  readonly askParent?: (question: string) => Promise<string>;
  readonly approvalStore?: ApprovalStore;
  readonly approvalReviewer?: ApprovalReviewer;
  readonly startedAtMs: number;
  readonly source: RunSource;
  pricingKnown: boolean;
  delegate?: DelegationPort;
  toolMap: Map<string, ToolDefinition>;
  dynamicTools: Set<string>;
  /** Dynamic tools activated since the last successful model call; protected from soft-target eviction. */
  recentlyActivatedTools: Set<string>;
  /** Catalog names loaded in a previous run; hints only, never callable until activated. */
  toolHints: Set<string>;
  /** Stricter limits learned from confirmed 413 size rejections during this run. */
  learnedLimitTokens?: number;
  learnedMaxRequestBytes?: number;
  approvalDecisions: Map<string, ToolApprovalDecision>;
  toolCallCache: Map<string, JsonValue>;
  toolStarts: Map<string, number>;
  repeatedToolCalls: number;
  readonly signal: AbortSignal;
  readonly runAbortController: AbortController;
  stepAbortController?: AbortController;
  readonly state: RunState;
  readonly pendingSteers: string[];
  readonly pendingFollowUps: string[];
  steerSeq: number;
  settlingTerminal: boolean;
  wrapUpReason?: LimitReason;
  pauseReason?: PauseReason;
  outputAttempts: number;
  autoContinueCount: number;
  extraTurns: number;
  extraToolCalls: number;
  extraTokens: number;
  extraCostUsd: number;
  now(): number;
  newId(prefix: string): string;
  emit(event: RunEvent): void;
  registerTools(tools: readonly ToolDefinition[]): readonly string[];
  steer(message: string): Promise<SteerResult>;
  followUp(message: string): Promise<FollowUpResult>;
  cancel(reason?: string): void;
}

export function toErrorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

function assertToolDefinition(tool: ToolDefinition): void {
  if (!tool.name || !tool.name.trim()) {
    throw new ValidationError("ToolDefinition.name must be a non-empty string");
  }
  if (!tool.description || !tool.description.trim()) {
    throw new ValidationError(`ToolDefinition "${tool.name}" must have a description`);
  }
  if (!tool.inputSchema || typeof tool.inputSchema !== "object") {
    throw new ValidationError(`ToolDefinition "${tool.name}" must have an input schema`);
  }
  if (typeof tool.execute !== "function") {
    throw new ValidationError(`ToolDefinition "${tool.name}" must have an execute function`);
  }
}

export function validateAgentDefinition(agent: AgentDefinition): Map<string, ToolDefinition> {
  if (!agent.id || !agent.id.trim()) {
    throw new ValidationError("AgentDefinition.id must be a non-empty string");
  }
  if (!agent.model?.model || !agent.model.model.trim()) {
    throw new ValidationError("AgentDefinition.model.model must be a non-empty string");
  }
  const toolMap = new Map<string, ToolDefinition>();
  for (const tool of agent.tools ?? []) {
    assertToolDefinition(tool);
    if (toolMap.has(tool.name)) {
      throw new ValidationError(`Duplicate tool name "${tool.name}" in AgentDefinition`);
    }
    toolMap.set(tool.name, tool);
  }
  return toolMap;
}

export function createMessageId(prefix: string, source: RunSource = systemRunSource): string {
  return source.id(prefix);
}

function withMessageIds(messages: readonly Message[], source: RunSource): Message[] {
  return messages.map((message) => {
    const clone = structuredClone(message);
    if (!clone.id) clone.id = createMessageId("msg", source);
    return clone;
  });
}

export function buildInitialMessages(input: RunInput, source: RunSource = systemRunSource): Message[] {
  const messages: Message[] = input.messages ? structuredClone([...input.messages]) : [];
  if (input.prompt !== undefined) {
    messages.push({ role: "user", content: input.prompt });
  }
  if (messages.length === 0) {
    throw new ValidationError("RunInput must provide either a prompt or at least one message");
  }
  return withMessageIds(messages, source);
}

function createLinkedRunController(externalSignal?: AbortSignal): AbortController {
  const controller = new AbortController();
  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort(externalSignal.reason);
    } else {
      externalSignal.addEventListener(
        "abort",
        () => {
          controller.abort(externalSignal.reason);
        },
        { once: true },
      );
    }
  }
  return controller;
}

export function createStepSignal(session: RunSession): {
  signal: AbortSignal;
  cleanup: () => void;
} {
  const stepController = new AbortController();
  session.stepAbortController = stepController;

  const onRunAbort = () => {
    stepController.abort(session.signal.reason);
  };
  if (session.signal.aborted) {
    stepController.abort(session.signal.reason);
  } else {
    session.signal.addEventListener("abort", onRunAbort, { once: true });
  }

  return {
    signal: stepController.signal,
    cleanup: () => {
      session.signal.removeEventListener("abort", onRunAbort);
      if (session.stepAbortController === stepController) {
        session.stepAbortController = undefined;
      }
    },
  };
}

export function createRunSession(params: {
  runId: string;
  agent: AgentDefinition;
  identity: RunIdentity;
  model: ModelProviderPort;
  executionAdapter: ExecutionAdapter;
  memory?: MemoryPort;
  managedMemory?: ManagedMemoryPort;
  knowledge?: KnowledgePort;
  telemetry?: TelemetrySink;
  toolMap?: ReadonlyMap<string, ToolDefinition>;
  approvalStore?: ApprovalStore;
  approvalReviewer?: ApprovalReviewer;
  signal?: AbortSignal;
  onEvent?: (event: RunEvent) => void;
  resumeFromState?: RunState;
  seedCompaction?: RunState["compaction"];
  seedLoadedTools?: readonly string[];
  seedApprovalDecisions?: RunState["approvalDecisions"];
  threadId?: string;
  deps?: unknown;
  askParent?: (question: string) => Promise<string>;
  source?: RunSource;
}): RunSession {
  const source = params.source ?? systemRunSource;
  const state = params.resumeFromState
    ? migrateRunState(params.resumeFromState)
    : createInitialRunState(params.runId, [], {
        ...(params.threadId !== undefined ? { threadId: params.threadId } : {}),
        agentId: params.agent.id,
        ...(params.agent.version !== undefined ? { agentVersion: params.agent.version } : {}),
        now: source.now(),
      });
  if (params.resumeFromState) {
    assertAgentCompatible(state, params.agent);
  } else {
    if (params.seedCompaction) {
      state.compaction = structuredClone(params.seedCompaction);
    }
    if (params.seedApprovalDecisions) {
      state.approvalDecisions = structuredClone(params.seedApprovalDecisions);
    }
  }
  const runAbortController = createLinkedRunController(params.signal);
  const redactor = createSecretRedactor(params.agent.redaction);
  const contextPolicy = resolveContextPolicy(params.agent, params.model.capabilities);
  if (!state.agentId) state.agentId = params.agent.id;
  if (!state.agentVersion && params.agent.version) state.agentVersion = params.agent.version;
  if (!state.threadId && params.threadId) state.threadId = params.threadId;
  if (state.enrichments === undefined) state.enrichments = [];

  const session: RunSession = {
    runId: params.runId,
    agent: params.agent,
    identity: params.identity,
    model: params.model,
    executionAdapter: params.executionAdapter,
    memory: params.memory,
    managedMemory: params.managedMemory,
    knowledge: params.knowledge,
    telemetry: params.telemetry,
    redactor,
    contextPolicy,
    ...(params.deps !== undefined ? { deps: params.deps } : {}),
    ...(params.askParent ? { askParent: params.askParent } : {}),
    ...(params.approvalStore ? { approvalStore: params.approvalStore } : {}),
    ...(params.approvalReviewer ? { approvalReviewer: params.approvalReviewer } : {}),
    startedAtMs: source.now(),
    source,
    pricingKnown: Boolean(params.agent.model.pricing ?? params.model.pricing),
    toolMap: new Map(params.toolMap ?? []),
    dynamicTools: new Set(),
    recentlyActivatedTools: new Set(),
    toolHints: new Set(
      params.resumeFromState ? [] : (params.seedLoadedTools ?? []),
    ),
    approvalDecisions: new Map(Object.entries(state.approvalDecisions ?? {})),
    toolCallCache: new Map(),
    toolStarts: new Map(),
    repeatedToolCalls: 0,
    signal: runAbortController.signal,
    runAbortController,
    state,
    pendingSteers: [],
    pendingFollowUps: [],
    steerSeq: 0,
    settlingTerminal: false,
    outputAttempts: 0,
    autoContinueCount: 0,
    extraTurns: 0,
    extraToolCalls: 0,
    extraTokens: 0,
    extraCostUsd: 0,
    now: () => source.now(),
    newId: (prefix) => source.id(prefix),
    emit(event) {
      params.onEvent?.({ schemaVersion: EVENT_SCHEMA_VERSION, ...event });
    },
    registerTools(tools: readonly ToolDefinition[]): readonly string[] {
      const maxLoadedTools = Math.max(1, session.agent.limits?.maxLoadedTools ?? 20);
      const loaded: string[] = [];
      const evicted: string[] = [];
      const batch = new Set(tools.map((tool) => tool.name));
      const policy = session.contextPolicy;
      const hardLimit = Math.max(
        1,
        Math.floor(policy.inputLimitTokens ?? policy.usableTokens ?? 32_000),
      );
      // Use the same soft planning target as the per-request planner so a tool
      // reported as active is actually exposed on the next request. Leave room
      // for the tool result that will be recorded for this call.
      const softLimit =
        policy.requestPlanning === "legacy"
          ? hardLimit
          : Math.max(1, Math.floor(hardLimit * policy.softTargetRatio));
      const targetTokens = Math.max(1, softLimit - 256);
      const maxToolsRoute = policy.maxTools;
      const latestUserIndex = (() => {
        for (let index = session.state.messages.length - 1; index >= 0; index -= 1) {
          if (session.state.messages[index]?.role === "user") return index;
        }
        return 0;
      })();
      const protectedMessages = session.state.messages.slice(latestUserIndex);
      const projectedSchema = (tool: ToolDefinition) =>
        projectToolSchemaCached(tool, session.agent.model.provider ?? "default");
      const toolSchemas = (extra?: ToolDefinition) => {
        const definitions = [...session.toolMap.values()];
        if (extra && !session.toolMap.has(extra.name)) definitions.push(extra);
        return definitions
          .map(projectedSchema)
          .sort((left, right) => left.name.localeCompare(right.name));
      };
      const fitsBudget = (extra?: ToolDefinition): boolean => {
        const schemas = toolSchemas(extra);
        if (maxToolsRoute !== undefined && schemas.length > maxToolsRoute) return false;
        if (policy.inputAccounting === "nexus-v1") {
          const tokens = accountGatewayRequest({
            systemInstructions: session.agent.instructions,
            messages: protectedMessages,
            tools: schemas,
          }).estimatedInputTokens;
          return tokens <= targetTokens;
        }
        const tokens =
          estimateTextTokens(session.agent.instructions) +
          protectedMessages.reduce((sum, message) => sum + estimateMessageTokens(message), 0) +
          estimateToolSchemaTokens(schemas);
        return tokens <= targetTokens;
      };
      const evictOne = (): boolean => {
        const victim = [...session.dynamicTools].find((name) => !batch.has(name));
        if (!victim) return false;
        session.dynamicTools.delete(victim);
        session.toolMap.delete(victim);
        evicted.push(victim);
        return true;
      };
      for (const tool of tools) {
        if (session.toolMap.has(tool.name)) {
          // Refresh insertion order so the least recently used dynamic tool is
          // evicted first when the session reaches its tool limit.
          if (session.dynamicTools.has(tool.name)) {
            session.dynamicTools.delete(tool.name);
            session.dynamicTools.add(tool.name);
          }
          loaded.push(tool.name);
          continue;
        }
        if (!authorizeTool(tool, session.identity).authorized) continue;
        assertToolDefinition(tool);
        while (session.dynamicTools.size >= maxLoadedTools) {
          if (!evictOne()) break;
        }
        if (session.dynamicTools.size >= maxLoadedTools) continue;
        while (!fitsBudget(tool)) {
          if (!evictOne()) break;
        }
        if (!fitsBudget(tool)) continue;
        session.toolMap.set(tool.name, tool);
        session.dynamicTools.add(tool.name);
        loaded.push(tool.name);
      }
      if (loaded.length > 0 || evicted.length > 0) {
        for (const name of evicted) session.recentlyActivatedTools.delete(name);
        for (const name of loaded) {
          if (session.dynamicTools.has(name)) {
            session.recentlyActivatedTools.add(name);
          }
        }
        const names = new Set(session.state.loadedTools ?? []);
        for (const name of evicted) names.delete(name);
        for (const name of loaded) {
          names.delete(name);
          names.add(name);
        }
        session.state.loadedTools = [...names];
      }
      if (loaded.length > 0) {
        session.emit({
          type: "tool.loaded",
          runId: session.runId,
          turn: session.state.turn,
          tools: loaded,
        });
      }
      return loaded;
    },
    async steer(message: string): Promise<SteerResult> {
      if (isTerminalStatus(session.state.status) || session.settlingTerminal) {
        return {
          accepted: false,
          reason: "Run has already terminated",
          status: session.state.status,
        };
      }
      if (!message || !message.trim()) {
        return {
          accepted: false,
          reason: "Steering message must be non-empty",
          status: session.state.status,
        };
      }
      session.pendingSteers.push(message);
      session.stepAbortController?.abort(new SteerInterruptSignal());
      return {
        accepted: true,
        status: session.state.status,
      };
    },
    async followUp(message: string): Promise<FollowUpResult> {
      if (isTerminalStatus(session.state.status) || session.settlingTerminal) {
        return {
          accepted: false,
          reason: "Run has already terminated",
          queueLength: 0,
          status: session.state.status,
        };
      }
      if (!message || !message.trim()) {
        return {
          accepted: false,
          reason: "Follow-up message must be non-empty",
          queueLength: session.pendingFollowUps.length,
          status: session.state.status,
        };
      }
      session.pendingFollowUps.push(message);
      const queueLength = session.pendingFollowUps.length;
      session.emit({
        type: "run.followup_queued",
        runId: session.runId,
        turn: session.state.turn,
        message: session.redactor.redactString(message),
        queueLength,
      });
      return {
        accepted: true,
        queueLength,
        status: session.state.status,
      };
    },
    cancel(reason = "Run cancelled via RunHandle") {
      if (isTerminalStatus(session.state.status) || session.settlingTerminal) {
        return;
      }
      session.runAbortController.abort(reason);
    },
  };

  if (params.agent.toolCatalog?.length) {
    if (!session.toolMap.has("search_tools")) {
      const searchTool = createToolSearchTool(params.agent.toolCatalog, {
        selectionMode:
          contextPolicy.requestPlanning === "legacy" ? "legacy" : "selective",
      });
      session.toolMap.set(searchTool.name, searchTool);
    }
    session.emit({
      type: "tool.catalog.loaded",
      runId: session.runId,
      turn: 0,
      tools: params.agent.toolCatalog
        .filter((tool) => authorizeTool(tool, session.identity).authorized)
        .map((tool) => tool.name),
    });
    // A resumed run must preserve tools needed by in-flight work, revalidated
    // against the current catalogue, grants and budget. A new run only treats
    // previously loaded names as non-callable hints; discovery must activate
    // relevant schemas for the current task.
    const previouslyLoaded = params.resumeFromState
      ? (params.resumeFromState.loadedTools ?? state.loadedTools ?? [])
      : [];
    if (previouslyLoaded.length > 0) {
      const byName = new Map(params.agent.toolCatalog.map((tool) => [tool.name, tool]));
      const tools = previouslyLoaded
        .map((name) => byName.get(name))
        .filter((tool): tool is ToolDefinition => tool !== undefined);
      state.loadedTools = [];
      session.registerTools(tools);
    }
  }

  return session;
}

export function startTelemetrySpan(
  session: RunSession,
  name: string,
  attributes?: JsonObject,
): TelemetrySpan {
  const span = session.telemetry?.onSpanStart?.(name, attributes);
  return span ?? { end: () => {} };
}

export function toolProvenanceFor(tool: ToolDefinition | undefined): Required<Pick<ToolEventProvenance, "toolSource">> & Omit<ToolEventProvenance, "toolSource" | "latencyMs"> {
  let toolSource: ToolEventSource = "builtin";
  if (tool?.source === "mcp") toolSource = "mcp";
  else if (tool?.source === "delegation" || tool?.source === "handoff") toolSource = "subagent";
  return {
    toolSource,
    ...(tool?.mcpServerName ? { mcpServerName: tool.mcpServerName } : {}),
    ...(tool?.mcpToolName ? { mcpToolName: tool.mcpToolName } : {}),
  };
}

export function markToolRequested(session: RunSession, callId: string): void {
  session.toolStarts.delete(callId);
}

/**
 * Stamp the start of a real tool invocation and emit `tool.started`.
 *
 * Call sites must have cleared authorization, approval policy and approval
 * waits already; this function is the last thing that happens before the
 * tool's `execute` runs, so a denied, skipped or waiting call can never
 * produce it. Retries of the same `callId` bump `attempt`.
 */
export function markToolStarted(
  session: RunSession,
  tool: ToolDefinition | undefined,
  callId: string,
  toolName: string,
  attempt: number,
): void {
  const timestampMs = session.now();
  session.toolStarts.set(callId, timestampMs);
  session.emit({
    type: "tool.started",
    runId: session.runId,
    turn: session.state.turn,
    callId,
    toolName,
    attempt,
    timestampMs,
    ...toolProvenanceFor(tool),
  });
}

/**
 * Latency of the last real invocation: from `tool.started` to now, excluding
 * approval waits and retry delays that happened before the invocation.
 * Returns `undefined` when the tool never started (denied, skipped, waiting).
 */
export function toolLatencyMs(session: RunSession, callId: string): number | undefined {
  const startedAt = session.toolStarts.get(callId);
  if (startedAt === undefined) return undefined;
  return Math.max(0, session.now() - startedAt);
}

export async function setRunStatus(session: RunSession, to: RunStatus): Promise<void> {
  if (isTerminalStatus(session.state.status)) {
    return;
  }
  const from = session.state.status;
  session.state.status = transitionRunStatus(from, to);
  session.state.updatedAtMs = session.now();
  await session.executionAdapter.onStateTransition?.(structuredClone(session.state));
  session.emit({
    type: "state.transition",
    runId: session.runId,
    from,
    to,
    turn: session.state.turn,
  });
}

export async function recordToolResult(
  session: RunSession,
  callId: string,
  toolName: string,
  result: JsonValue,
  isError: boolean,
): Promise<void> {
  const scrubbed = session.redactor.redactJson(result);
  const maxTokens =
    session.agent.context?.maxToolResultTokens ?? session.contextPolicy.maxToolResultTokens;
  const raw = typeof scrubbed === "string" ? scrubbed : JSON.stringify(scrubbed);
  let content: JsonValue = scrubbed;
  let truncated = false;
  let artifactRef: string | undefined;
  if (estimateTextTokens(raw) > maxTokens) {
    const preview = raw.slice(0, Math.max(128, maxTokens * 3));
    if (session.agent.artifacts) {
      const stored = await session.agent.artifacts.put(scrubbed, {
        runId: session.runId,
        toolName,
        callId,
      });
      artifactRef = stored.uri ?? stored.id;
    }
    const preserved =
      scrubbed !== null && typeof scrubbed === "object" && !Array.isArray(scrubbed)
        ? (scrubbed as Record<string, JsonValue>)
        : undefined;
    const id = preserved?.id;
    const nextCursor = preserved?.nextCursor ?? preserved?.nextCursorToken;
    const continuationToken = preserved?.continuationToken;
    content = {
      truncated: true,
      preview,
      originalLength: raw.length,
      originalType: typeof scrubbed,
      note: "The result was truncated. Use a smaller limit, paginate with the continuation token, or request fewer fields to see the rest.",
      ...(artifactRef !== undefined ? { artifactRef } : {}),
      ...(typeof id === "string" || typeof id === "number" ? { id } : {}),
      ...(typeof nextCursor === "string" || typeof nextCursor === "number"
        ? { nextCursor }
        : {}),
      ...(typeof continuationToken === "string" || typeof continuationToken === "number"
        ? { continuationToken }
        : {}),
    };
    truncated = true;
  }
  // Events and artifacts keep the original redacted representation. Only
  // the tool message supplied to chat history uses presentation formatting.
  const chat = session.agent.conversationalToolResults && !isError;
  const message: Extract<Message, { role: "tool" }> = {
    id: session.newId("tool"),
    role: "tool",
    callId,
    toolName,
    content: chat ? plainMcpText(result, scrubbed) ?? scrubbed : content,
    isError,
  };
  session.state.messages.push(chat && truncated
    ? previewToolMessage(message, Math.floor(maxTokens * 4), artifactRef)
    : message);
  if (truncated) {
    session.emit({
      type: "tool.truncated",
      runId: session.runId,
      turn: session.state.turn,
      callId,
      toolName,
      originalLength: raw.length,
      previewLength: Math.max(128, maxTokens * 3),
      ...(artifactRef !== undefined ? { artifactRef } : {}),
    });
  }
  const tool = session.toolMap.get(toolName);
  const latencyMs = toolLatencyMs(session, callId);
  session.emit({
    type: "tool.completed",
    runId: session.runId,
    turn: session.state.turn,
    callId,
    toolName,
    result: content,
    isError,
    ...(latencyMs !== undefined ? { latencyMs } : {}),
    ...toolProvenanceFor(tool),
  });
}

export function recordApprovalDenial(
  session: RunSession,
  callId: string,
  toolName: string,
  reason: string,
): void {
  const cleanReason = session.redactor.redactString(reason);
  const latencyMs = toolLatencyMs(session, callId);
  session.emit({
    type: "tool.denied",
    runId: session.runId,
    turn: session.state.turn,
    callId,
    toolName,
    reason: cleanReason,
    ...(latencyMs !== undefined ? { latencyMs } : {}),
    ...toolProvenanceFor(session.toolMap.get(toolName)),
  });
  session.state.messages.push({
    id: session.newId("tool"),
    role: "tool",
    callId,
    toolName,
    content: { error: "Approval denied", reason: cleanReason },
    isError: true,
  });
}

export async function flushPendingSteers(
  session: RunSession,
  unexecutedToolCalls: readonly ToolCallRequest[] = [],
): Promise<boolean> {
  if (session.pendingSteers.length === 0) {
    return false;
  }
  session.state.pendingApprovals = undefined;

  const existingToolCallIds = new Set<string>();
  const lastAssistantIdx = [...session.state.messages]
    .reverse()
    .findIndex((m) => m.role === "assistant" && m.toolCalls && m.toolCalls.length > 0);
  if (lastAssistantIdx !== -1) {
    const absIdx = session.state.messages.length - 1 - lastAssistantIdx;
    for (let i = absIdx + 1; i < session.state.messages.length; i += 1) {
      const m = session.state.messages[i]!;
      if (m.role === "tool") existingToolCallIds.add(m.callId);
    }
  }

  const skippedCallIds: string[] = [];
  for (const tc of unexecutedToolCalls) {
    if (!existingToolCallIds.has(tc.callId)) {
      skippedCallIds.push(tc.callId);
      await recordToolResult(
        session,
        tc.callId,
        tc.name,
        { skipped: true, reason: "Redirected by steering" },
        true,
      );
    }
  }

  while (session.pendingSteers.length > 0) {
    const rawMsg = session.pendingSteers.shift()!;
    const cleanMsg = session.redactor.redactString(rawMsg);
    session.steerSeq += 1;
    const opId = buildSteerOpId(session.runId, session.state.turn, session.steerSeq);
    const committedMsg = await session.executionAdapter.executeStep<string>(
      {
        opId,
        runId: session.runId,
        turn: session.state.turn,
        kind: "steer",
        stateSnapshot: structuredClone(session.state),
      },
      async () => cleanMsg,
    );
    session.state.messages.push({
      id: session.newId("user"),
      role: "user",
      content: committedMsg,
    });
    session.emit({
      type: "run.steered",
      runId: session.runId,
      turn: session.state.turn,
      message: committedMsg,
      skippedCallIds: skippedCallIds.splice(0),
    });
  }

  if (session.state.status !== "BuildingContext" && !isTerminalStatus(session.state.status)) {
    await setRunStatus(session, "BuildingContext");
  }
  return true;
}

export function recordModelUsage(session: RunSession, usage: UsageMetrics): void {
  const { counters } = session.state;
  const pricing = session.agent.model.pricing ?? session.model.pricing;
  const computedCost = computeCostUsd(usage, pricing);
  const costUsd = usage.costUsd ?? computedCost;
  session.pricingKnown = costUsd !== undefined;
  counters.turns += 1;
  counters.inputTokens += usage.inputTokens;
  counters.outputTokens += usage.outputTokens;
  counters.totalTokens += usage.totalTokens;
  counters.cachedInputTokens += usage.cachedInputTokens ?? 0;
  counters.costUsd += costUsd ?? 0;
  session.state.updatedAtMs = session.now();
  session.telemetry?.onMetric?.("runtime.turn.total_tokens", usage.totalTokens, {
    runId: session.runId,
    turn: session.state.turn,
  });
  const cachedTokens = usage.cachedInputTokens ?? 0;
  session.telemetry?.onMetric?.("runtime.turn.cached_input_tokens", cachedTokens, {
    runId: session.runId,
    turn: session.state.turn,
  });
  if (usage.inputTokens > 0) {
    session.telemetry?.onMetric?.("runtime.turn.cache_hit_ratio", cachedTokens / usage.inputTokens, {
      runId: session.runId,
      turn: session.state.turn,
    });
  }
  if (costUsd !== undefined) {
    session.telemetry?.onMetric?.("runtime.turn.cost_usd", costUsd, {
      runId: session.runId,
      turn: session.state.turn,
    });
  }
}

export async function settleCancelled(session: RunSession, reason: string): Promise<RunOutcome> {
  session.settlingTerminal = true;
  const cleanReason = session.redactor.redactString(reason);
  if (!isTerminalStatus(session.state.status)) {
    session.state.pendingApprovals = undefined;
    await setRunStatus(session, "Cancelled");
    session.emit({
      type: "run.cancelled",
      runId: session.runId,
      reason: cleanReason,
      counters: structuredClone(session.state.counters),
    });
  }
  return {
    status: "Cancelled",
    runId: session.runId,
    reason: cleanReason,
    counters: structuredClone(session.state.counters),
    state: structuredClone(session.state),
  };
}

export async function settleFailed(session: RunSession, err: unknown): Promise<RunOutcome> {
  session.settlingTerminal = true;
  const code = err instanceof RuntimeError ? err.code : "TERMINAL_RUN_ERROR";
  const message = session.redactor.redactString(toErrorMessage(err));
  const retryable = err instanceof RuntimeError ? err.retryable : false;

  if (!isTerminalStatus(session.state.status)) {
    session.state.pendingApprovals = undefined;
    session.state.error = { code, message };
    await setRunStatus(session, "Failed");
    session.emit({
      type: "run.failed",
      runId: session.runId,
      code,
      message,
      counters: structuredClone(session.state.counters),
    });
  }
  return {
    status: "Failed",
    runId: session.runId,
    error: { code, message, retryable },
    counters: structuredClone(session.state.counters),
    state: structuredClone(session.state),
  };
}

export async function settleCompleted(
  session: RunSession,
  output: string,
  finishReason: RunFinishReason = "stop",
): Promise<RunOutcome> {
  session.settlingTerminal = true;
  const cleanOutput = session.redactor.redactString(output);
  session.state.finalOutput = cleanOutput;
  session.state.finishReason = finishReason;
  if (session.wrapUpReason !== undefined) {
    session.state.wrapUpReason = session.wrapUpReason;
  }
  const citations = collectCitations(session);
  if (citations.length > 0) session.state.citations = citations;
  await setRunStatus(session, "Completed");

  const managedConfigured = session.agent.managedMemory !== undefined;
  const writePolicy = managedConfigured
    ? "none"
    : (session.agent.memory?.writePolicy ?? "final-output");
  if (!managedConfigured && session.memory && writePolicy === "final-output") {
    await session.memory.write({
      runId: session.runId,
      ...(session.state.threadId !== undefined ? { threadId: session.state.threadId } : {}),
      tenantId: session.identity.tenantId,
      principalId: session.identity.principalId,
      scope: session.agent.memory?.defaultScope ?? "run",
      key: "final_output",
      content: cleanOutput,
      metadata: { idempotencyKey: `${session.runId}:final_output` },
    });
  }

  session.emit({
    type: "run.completed",
    runId: session.runId,
    output: cleanOutput,
    finishReason,
    counters: structuredClone(session.state.counters),
    ...(citations.length > 0 ? { citations } : {}),
  });
  return {
    status: "Completed",
    runId: session.runId,
    output: cleanOutput,
    finishReason,
    counters: structuredClone(session.state.counters),
    ...(citations.length > 0 ? { citations } : {}),
    state: structuredClone(session.state),
  };
}

function collectCitations(session: RunSession): NonNullable<RunState["citations"]> {
  const byId = new Map<string, NonNullable<RunState["citations"]>[number]>();
  const enrichment = session.state.enrichments?.at(-1);
  if (!enrichment) return [];
  for (const snippet of enrichment.knowledge) {
    if (byId.has(snippet.id)) continue;
    byId.set(snippet.id, {
      id: snippet.id,
      source: snippet.source,
      ...(snippet.title !== undefined ? { title: snippet.title } : {}),
      ...(snippet.uri !== undefined ? { uri: snippet.uri } : {}),
      ...(snippet.score !== undefined ? { score: snippet.score } : {}),
    });
  }
  return [...byId.values()];
}

export async function settleHandoff(
  session: RunSession,
  request: HandoffRequest,
): Promise<RunOutcome> {
  if (request.toAgentId === session.agent.id) {
    throw new HandoffLoopError(
      `Agent "${session.agent.id}" cannot hand off to itself`,
      { toAgentId: request.toAgentId },
    );
  }
  if (
    session.agent.handoffs &&
    !session.agent.handoffs.some((target) => target.agentId === request.toAgentId)
  ) {
    throw new PolicyViolationError(
      `Handoff target "${request.toAgentId}" is not declared by agent "${session.agent.id}"`,
      { toAgentId: request.toAgentId },
    );
  }
  session.settlingTerminal = true;
  session.state.finishReason = "stop";
  if (!isTerminalStatus(session.state.status)) {
    await setRunStatus(session, "Handoff");
  }
  session.emit({
    type: "run.handoff",
    runId: session.runId,
    fromAgentId: session.agent.id,
    toAgentId: request.toAgentId,
    ...(request.reason !== undefined ? { reason: request.reason } : {}),
    context: request.context,
    ...(request.returnToParent !== undefined
      ? { returnToParent: request.returnToParent }
      : {}),
  });
  return {
    status: "Handoff",
    runId: session.runId,
    toAgentId: request.toAgentId,
    ...(request.reason !== undefined ? { reason: request.reason } : {}),
    context: request.context,
    ...(request.returnToParent !== undefined
      ? { returnToParent: request.returnToParent }
      : {}),
    input: buildHandoffInput(session.state, request.context),
    counters: structuredClone(session.state.counters),
    state: structuredClone(session.state),
  };
}

export async function settlePaused(
  session: RunSession,
  reason: PauseReason,
): Promise<RunOutcome> {
  session.settlingTerminal = true;
  session.state.finishReason = "limit";
  if (!isTerminalStatus(session.state.status)) {
    await setRunStatus(session, "Paused");
  }
  session.emit({
    type: "run.paused",
    runId: session.runId,
    turn: session.state.turn,
    reason,
    counters: structuredClone(session.state.counters),
    internal: true,
  });
  return {
    status: "Paused",
    runId: session.runId,
    reason,
    counters: structuredClone(session.state.counters),
    internal: true,
    state: structuredClone(session.state),
  };
}
