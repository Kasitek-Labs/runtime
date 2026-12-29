import type { RunOutcome, RunEvent } from "./events.js";
import type { RunState, RunStatus } from "./lifecycle.js";
import type {
  CommercialBudget,
  CompactionConfig,
  ContextPolicy,
  JsonObject,
  JsonSchema,
  JsonValue,
  KnowledgeQuery,
  KnowledgeSnippet,
  ManagedMemoryPolicy,
  ManagedMemoryRecallQuery,
  ManagedMemoryResolution,
  ManagedMemoryResolveQuery,
  ManagedMemoryRetrievalResult,
  MemoryEntry,
  MemoryPolicy,
  MemoryQuery,
  Message,
  ModelCapabilities,
  ModelConfig,
  ModelFallback,
  ModelPricing,
  RedactionConfig,
  RetryConfig,
  RetrievalConfig,
  RunIdentity,
  RunInput,
  RunLimits,
  ToolCallRequest,
  UsageMetrics,
} from "./types.js";
import type { AgentSessionPolicy, HandoffRequest, HandoffTarget } from "./orchestration.js";
import type { ApprovalPolicy, ApprovalScope, ToolApprovalMetadata } from "./approvals.js";


export interface ToolExecutionContext {
  runId: string;
  threadId?: string;
  turn: number;
  callId: string;
  identity: RunIdentity;
  signal: AbortSignal;
  idempotencyKey?: string;
  delegate?: DelegationPort;
  requestHandoff?: (request: HandoffRequest) => Promise<never>;
  askParent?: (question: string) => Promise<string>;
  deps?: unknown;
  metadata?: JsonObject;
  onEvent?: (event: RunEvent) => void;
  /**
   * Register catalog tools for the next model turn. Returns the names that
   * were actually loaded (some may be skipped by the per-run cap).
   */
  registerTools?: (tools: readonly ToolDefinition[]) => readonly string[];
}

export interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: JsonSchema;
  outputSchema?: JsonSchema;
  /** Where this tool came from. Used for policy matching and approval display. */
  source?: ToolApprovalMetadata["source"];
  /** Risk class used by the approval policy engine. */
  risk?: ToolApprovalMetadata["risk"];
  connectionId?: string;
  target?: string;
  displayName?: string;
  /** MCP server name when this tool is exposed by an MCP server. */
  mcpServerName?: string;
  /** Original tool name advertised by the MCP server (before any prefix). */
  mcpToolName?: string;
  annotations?: ToolApprovalMetadata["annotations"];
  requiredGrants?: readonly string[];
  requiresApproval?: boolean | ((args: JsonObject, identity: RunIdentity) => boolean);
  timeoutMs?: number;
  retry?: RetryConfig;
  idempotencyKey?: string;
  parallelSafe?: boolean;
  execute(args: JsonObject, ctx: ToolExecutionContext): Promise<JsonValue>;
}

export type UnauthorizedToolMode = "deny-to-model" | "fail-run";

export interface HookContext {
  runId: string;
  turn: number;
  identity: RunIdentity;
  state: RunState;
}

export interface RuntimeHooks {
  onInput?(
    input: RunInput,
    ctx: HookContext,
  ): Promise<RunInput> | RunInput;
  beforeModel?(
    request: ModelRequest,
    ctx: HookContext,
  ): Promise<ModelRequest> | ModelRequest;
  afterModel?(
    response: ModelResponse,
    ctx: HookContext,
  ): Promise<ModelResponse> | ModelResponse;
  beforeTool?(
    call: ToolCallRequest,
    ctx: HookContext,
  ): Promise<ToolCallRequest | { action: "deny"; reason: string }> | ToolCallRequest | { action: "deny"; reason: string };
  afterTool?(
    call: ToolCallRequest,
    result: JsonValue,
    ctx: HookContext,
  ): Promise<JsonValue> | JsonValue;
  onOutput?(output: string, ctx: HookContext): Promise<string> | string;
}

export interface PrepareStepContext {
  runId: string;
  turn: number;
  agent: AgentDefinition;
  state: RunState;
  messages: readonly Message[];
  tools: readonly ToolDefinition[];
  model: ModelConfig;
}

export interface PreparedStep {
  model?: ModelConfig;
  tools?: readonly ToolDefinition[];
  toolChoice?: "auto" | "none" | "required";
  systemInstructions?: string;
  messages?: readonly Message[];
  temperature?: number;
  maxOutputTokens?: number;
  reasoningEffort?: string;
}

export type PrepareStepHook = (
  ctx: PrepareStepContext,
) => Promise<PreparedStep | undefined> | PreparedStep | undefined;

export interface StopWhenContext {
  runId: string;
  turn: number;
  state: RunState;
  response: ModelResponse;
}

export type StopWhen = (ctx: StopWhenContext) => boolean;

export interface ArtifactStore {
  put(
    data: JsonValue,
    meta: { runId: string; toolName: string; callId: string },
  ): Promise<{ id: string; uri?: string }>;
}

export interface AgentDefinition {
  /** Present plain MCP text and bounded previews to conversational models. */
  conversationalToolResults?: boolean;
  id: string;
  name?: string;
  version?: string;
  description?: string;
  instructions: string;
  /** Default user tuning. Injected as a lower-authority user message. */
  tuning?: string;
  model: ModelConfig;
  tools?: readonly ToolDefinition[];
  /** Tools that can be discovered and loaded on demand by the runtime. */
  toolCatalog?: readonly ToolDefinition[];
  /** Approval policy for every tool call. When absent, tool-level requiresApproval is used. */
  approvalPolicy?: ApprovalPolicy;
  limits?: RunLimits;
  budget?: CommercialBudget;
  context?: ContextPolicy;
  retrieval?: RetrievalConfig;
  memory?: MemoryPolicy;
  /** Explicit managed memory policy. Requires a ManagedMemoryPort on the runtime/run. */
  managedMemory?: ManagedMemoryPolicy;
  outputSchema?: JsonSchema;
  outputRetries?: number;
  retry?: RetryConfig;
  fallbacks?: readonly ModelFallback[];
  artifacts?: ArtifactStore;
  sessionPolicy?: AgentSessionPolicy;
  handoffs?: readonly HandoffTarget[];
  hooks?: RuntimeHooks;
  prepareStep?: PrepareStepHook;
  stopWhen?: StopWhen;
  unauthorizedToolMode?: UnauthorizedToolMode;
  /**
   * @deprecated Since 0.1.0; scheduled for removal in 1.0.0.
   * Use `AgentDefinition.context` (`ContextPolicy`) instead.
   */
  compaction?: CompactionConfig;
  redaction?: RedactionConfig;
  metadata?: JsonObject;
}

export interface ToolSchemaEntry {
  name: string;
  description: string;
  inputSchema: JsonSchema;
}

export interface ResponseFormat {
  type: "json_schema";
  name?: string;
  schema: JsonSchema;
  strict?: boolean;
}

export interface ModelRequest {
  provider?: string;
  model: string;
  systemInstructions: string;
  messages: readonly Message[];
  tools: readonly ToolSchemaEntry[];
  toolChoice?: "auto" | "none" | "required";
  temperature?: number;
  maxOutputTokens?: number;
  /** Provider reasoning effort level. Omitted keeps the provider default. */
  reasoningEffort?: string;
  responseFormat?: ResponseFormat;
  cache?: boolean;
  cachedContent?: string;
}

export interface ModelDelta {
  type: "text.delta";
  messageId?: string;
  delta: string;
}

export interface ToolCallDelta {
  index: number;
  callId?: string;
  name?: string;
  argumentsDelta?: string;
}

export interface ReasoningDelta {
  delta: string;
}

export interface ModelResponse {
  content: string;
  toolCalls: readonly ToolCallRequest[];
  finishReason: "stop" | "tool_calls" | "length" | "error";
  usage: UsageMetrics;
  reasoning?: string;
  /** Model actually served by the provider, when it differs from the requested model. */
  servedModel?: string;
  /** Provider response/inference identifier, when available. */
  responseId?: string;
}

export interface ModelCallObserver {
  onStart(info: { requestedModel: string; provider?: string; attempt: number }): string;
  onComplete(info: {
    callId: string;
    requestedModel: string;
    provider?: string;
    response: ModelResponse;
    retryCount: number;
  }): void;
  onFail(info: {
    callId: string;
    requestedModel: string;
    provider?: string;
    attempt: number;
    error: unknown;
    retryable?: boolean;
  }): void;
}

export interface ModelGenerateOptions {
  signal?: AbortSignal;
  onDelta?: (delta: ModelDelta) => void;
  onToolCallDelta?: (delta: ToolCallDelta) => void;
  onReasoningDelta?: (delta: ReasoningDelta) => void;
  /** Internal runtime hook used by provider wrappers that report each upstream attempt. */
  modelCallObserver?: ModelCallObserver;
}

export interface PreparedModelRequest {
  /** Serialized request body that will be sent. */
  body: string;
  /** Serialized UTF-8 body size, when the adapter can measure it exactly. */
  requestBytes?: number;
}

export interface ModelProviderPort {
  readonly id: string;
  readonly capabilities?: ModelCapabilities;
  readonly pricing?: ModelPricing;
  /**
   * When true, the provider wrapper reports each real upstream request through
   * `ModelGenerateOptions.modelCallObserver` instead of having the runtime
   * emit one outer call event for the whole wrapper invocation.
   */
  readonly reportsProviderAttempts?: boolean;
  /**
   * Side-effect-free preparation of the exact outbound request body. The
   * runtime measures this before dispatch and the adapter sends the same
   * prepared payload.
   */
  prepareRequest?(request: ModelRequest, options?: ModelGenerateOptions): PreparedModelRequest;
  /** Capabilities for the actual route selected for this request, if known. */
  capabilitiesFor?(request: Pick<ModelRequest, "provider" | "model">): ModelCapabilities | undefined;
  generate(request: ModelRequest, options?: ModelGenerateOptions): Promise<ModelResponse>;
}

export interface ApprovalRequest {
  opId: string;
  runId: string;
  turn: number;
  callId: string;
  toolName: string;
  arguments: JsonObject;
  identity: RunIdentity;
  reason?: string;
}

export interface ApprovalDecision {
  approved: boolean;
  reason?: string;
  decidedBy?: string;
  requestId?: string;
  scope?: ApprovalScope;
  editedArguments?: JsonObject;
  autoReviewed?: boolean;
  decidedAtMs?: number;
  matchedRuleId?: string;
}

export type ExecutionStepKind =
  | "model"
  | "tool"
  | "approval"
  | "steer"
  | "child-run"
  | "retrieval"
  | "compaction"
  | "output";

export interface ExecutionStepContext {
  opId: string;
  runId: string;
  turn: number;
  kind: ExecutionStepKind;
  stateSnapshot?: RunState;
}

export interface ExecutionAdapter {
  readonly id: string;
  /** Adapters that can resolve several approval waits in one suspend. */
  readonly supportsBatchApprovals?: boolean;
  executeStep<T>(context: ExecutionStepContext, fn: () => Promise<T>): Promise<T>;
  awaitApproval(
    context: ExecutionStepContext,
    request: ApprovalRequest,
  ): Promise<ApprovalDecision>;
  onStateTransition?(state: RunState): Promise<void> | void;
}

export interface MemoryPort {
  readonly id: string;
  read(query: MemoryQuery): Promise<readonly MemoryEntry[]>;
  write(entry: Omit<MemoryEntry, "id" | "createdAtMs">): Promise<MemoryEntry>;
}

/**
 * Managed Memory retrieval/resolution port. Retrieval journals only opaque
 * references; resolution is called freshly at each uncommitted model call.
 */
export interface ManagedMemoryPort {
  readonly id: string;
  readonly available?: boolean;
  retrieve(query: ManagedMemoryRecallQuery): Promise<ManagedMemoryRetrievalResult>;
  resolve(query: ManagedMemoryResolveQuery): Promise<ManagedMemoryResolution>;
}

export interface KnowledgePort {
  readonly id: string;
  retrieve(query: KnowledgeQuery): Promise<readonly KnowledgeSnippet[]>;
  /**
   * Optional multi-query retrieval. Implementations return one result array per
   * query in input order. Cross-query fusion is intentionally not implied; a
   * caller that needs dedupe or fusion applies it explicitly.
   */
  retrieveBatch?(
    queries: readonly KnowledgeQuery[],
  ): Promise<readonly (readonly KnowledgeSnippet[])[]>;
}

export interface TelemetrySpan {
  end(attributes?: JsonObject): void;
}

export interface TelemetrySink {
  onSpanStart?(name: string, attributes?: JsonObject): TelemetrySpan | void;
  onMetric?(name: string, value: number, attributes?: JsonObject): void;
}

export interface SteerResult {
  accepted: boolean;
  reason?: string;
  status: RunStatus;
}

export interface FollowUpResult {
  accepted: boolean;
  reason?: string;
  queueLength: number;
  status: RunStatus;
}

export interface RunHandle {
  readonly runId: string;
  readonly state: RunState;
  readonly result: Promise<RunOutcome>;
  steer(message: string): Promise<SteerResult>;
  followUp(message: string): Promise<FollowUpResult>;
  cancel(reason?: string): void;
}

export interface RunStream extends AsyncIterable<RunEvent>, RunHandle {}

export interface StrategyExecutionContext {
  readonly runId: string;
  readonly agent: AgentDefinition;
  readonly identity: RunIdentity;
  readonly state: RunState;
  readonly signal?: AbortSignal;
  runNextLoopIteration(): Promise<RunOutcome | undefined>;
}

export interface ExecutionStrategy {
  readonly id: string;
  execute(ctx: StrategyExecutionContext): Promise<RunOutcome>;
}

export interface ChildRunRequest {
  parentRunId: string;
  parentTurn: number;
  agent: AgentDefinition;
  input: RunInput;
  identity: RunIdentity;
  signal?: AbortSignal;
}

export interface DelegationPort {
  runChild(request: ChildRunRequest): Promise<RunOutcome>;
}
