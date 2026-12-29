import type { ToolApprovalDecision } from "./approvals.js";
import type { JsonObject, JsonPrimitive, JsonSchema, JsonSchemaType, JsonValue } from "./json.js";
export type { JsonObject, JsonPrimitive, JsonSchema, JsonSchemaType, JsonValue };

export interface RunIdentity {
  tenantId?: string;
  principalId: string;
  grants: readonly string[];
}

export type LimitReason =
  | "turns"
  | "tool_calls"
  | "input_tokens"
  | "output_tokens"
  | "total_tokens"
  | "cost"
  | "duration";

export interface ModelPricing {
  inputPerMillionUsd?: number;
  outputPerMillionUsd?: number;
  cachedInputPerMillionUsd?: number;
}

/**
 * Versioned input-accounting methods the runtime can reproduce exactly.
 *
 * `nexus-v1` matches the KasiTek Cloud gateway estimate: over the normalized
 * `{ messages, tools }` wire request, `ceil(serializedBytes / 4)`, with a
 * minimum of 1. The runtime only claims parity when the provider is managed by
 * a gateway advertising this accounting.
 */
export type InputAccounting = "nexus-v1";

export const INPUT_ACCOUNTING_VERSIONS: readonly InputAccounting[] = ["nexus-v1"];

/** Serialized bytes per estimated input token for `nexus-v1` accounting. */
export const NEXUS_V1_BYTES_PER_TOKEN = 4;

/**
 * Optional, versioned inference limits. Unknown limits stay absent; a present
 * value is a hard ceiling. The runtime never infers a larger gateway cap from a
 * larger model window.
 */
export interface ModelCapabilities {
  contextWindow?: number;
  maxOutputTokens?: number;
  /** Hard cap the gateway enforces on estimated input tokens. */
  maxInputTokens?: number;
  /** Hard cap on serialized request body bytes. */
  maxRequestBytes?: number;
  /** Hard cap on the number of `tools` entries the gateway accepts. */
  maxTools?: number;
  /** Hard cap on the number of `messages` entries the gateway accepts. */
  maxMessages?: number;
  /** Versioned accounting the gateway uses to estimate input tokens. */
  inputAccounting?: InputAccounting;
  supportsTools?: boolean;
  supportsParallelToolCalls?: boolean;
  supportsStructuredOutput?: boolean;
  supportsPromptCaching?: boolean;
}

export interface RetryConfig {
  maxAttempts?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  retryOn?: readonly string[];
}

export interface ModelFallback {
  provider?: string;
  model: string;
}

export interface RunLimits {
  maxTurns?: number;
  maxToolCalls?: number;
  /**
   * @deprecated Since 0.1.0; scheduled for removal in 1.0.0. Per-tool-name caps
   * are not enforced — loop protection uses repeated-call fingerprints.
   * Kept in 0.x for config compatibility.
   */
  maxCallsPerTool?: number;
  /** Maximum number of catalog tools that can be loaded in one run. Defaults to 20. */
  maxLoadedTools?: number;
  maxConcurrentTools?: number;
  maxDurationMs?: number;
  wrapUpAtRemainingTurns?: number;
  maxInputTokens?: number;
  maxOutputTokens?: number;
  maxTotalTokens?: number;
  maxCostUsd?: number;
  /**
   * @deprecated Since 0.1.0; scheduled for removal in 1.0.0.
   * Use `AgentDefinition.context.contextWindow` or `context.overrideTokens`.
   */
  contextMaxTokens?: number;
}

/**
 * Commercial budget. The server owns the product decision; the runtime emits a
 * control-plane outcome instead of a user-facing error.
 */
export interface CommercialBudget {
  maxInputTokens?: number;
  maxOutputTokens?: number;
  maxTotalTokens?: number;
  maxCostUsd?: number;
  onExhausted?: "wrap-up" | "pause" | "end" | "auto-continue";
  autoContinueMax?: number;
  autoContinueTurns?: number;
  autoContinueToolCalls?: number;
  autoContinueTokens?: number;
  autoContinueCostUsd?: number;
}

export interface ContextPolicy {
  /** Override the model capability value. */
  contextWindow?: number;
  /** Absolute override for constrained hosts. Takes precedence over ratios. */
  overrideTokens?: number;
  compactAtRatio?: number; // default 0.80 of usable
  backgroundAtRatio?: number; // default 0.65 of usable
  /** Cheap maintenance starts here. Default 0.50 of usable. */
  maintenanceAtRatio?: number;
  hardCapRatio?: number; // default 0.95 of usable
  /**
   * @deprecated Since 0.1.0; scheduled for removal in 1.0.0.
   * The per-call request planner replaces post-compaction targets; the value
   * is still applied to the legacy compaction path.
   */
  postCompactTargetRatio?: number; // default 0.55 of usable
  reserveOutputTokens?: number | "auto";
  /**
   * Optional cost/latency ceiling as a share of the real model window.
   * Default 1.0 (no cap). 0.4 means a 1M model is treated as 400k.
   */
  costWindowRatio?: number;
  maxToolResultTokens?: number;
  keepRecentTurns?: number;
  /** Prefer a token budget for the raw recent tail. */
  keepRecentTokens?: number;
  summaryMaxTokens?: number;
  toolOutputMaxTokens?: number;
  /**
   * Soft share of the hard input limit reserved for optional content
   * (schemas beyond the essential set, memory, retrieval). Unused allocation
   * flows back to other components. Never lowers the hard limit. Default 0.85.
   */
  softTargetRatio?: number;
  /** Keep this many bytes of headroom below byte ceilings. Default 0. */
  byteSafetyMargin?: number;
  /**
   * `per-call` (default) plans each model call against every known route
   * limit. `legacy` keeps the pre-planner compaction-only behavior. The
   * compatibility toggle never disables the hard request boundary.
   */
  requestPlanning?: "per-call" | "legacy";
  /** Parse structured `INPUT_TOO_LARGE` rejections and rebuild once, smaller. Default true. */
  recovery?: boolean;
  /** Maximum smaller rebuilds after a confirmed size rejection. Default 1. */
  maxRecoveryAttempts?: number;
  summarizer?: (
    messages: readonly Message[],
    context: CompactionSummarizerContext,
  ) => Promise<string> | string;
}

export interface CompactionSummarizerContext {
  runId: string;
  turn: number;
  fromMessageId: string;
  toMessageId: string;
}

/**
 * @deprecated Since 0.1.0; scheduled for removal in 1.0.0 together with
 * `AgentDefinition.compaction`. Use {@link ContextPolicy} instead.
 * Kept in 0.x for compatibility.
 */
export interface CompactionConfig {
  enabled?: boolean;
  toolOutputMaxTokens?: number;
  keepRecentTurns?: number;
  summaryMaxTokens?: number;
  summarizer?: (messages: readonly Message[]) => Promise<string> | string;
}

export interface RetrievalConfig {
  memory?: {
    enabled?: boolean;
    limit?: number;
    scope?: MemoryScope;
    required?: boolean;
  };
  knowledge?: {
    enabled?: boolean;
    limit?: number;
    filter?: JsonObject;
    required?: boolean;
  };
  /** Defaults to tool when knowledge is attached; otherwise once-per-input. */
  mode?: "once-per-input" | "every-turn" | "tool";
  rewriteQuery?: (
    query: string,
    context: { runId: string; identity: RunIdentity },
  ) => Promise<string> | string;
  rerank?: (
    snippets: readonly KnowledgeSnippet[],
    context: { runId: string; queryText: string; identity: RunIdentity },
  ) => Promise<readonly KnowledgeSnippet[]> | readonly KnowledgeSnippet[];
}

export type MemoryScope = "run" | "thread" | "principal";
export type MemoryWritePolicy = "none" | "final-output" | "explicit";

export interface MemoryPolicy {
  writePolicy?: MemoryWritePolicy;
  defaultScope?: MemoryScope;
  maxEntryTokens?: number;
}

export type ManagedMemoryMode = "once-per-input" | "every-turn";

/**
 * Explicit host opt-in for managed Memory recall. Presence of this policy on
 * an agent enables the managed path (unless `enabled: false`); omitting it
 * preserves legacy MemoryPort behavior.
 */
export interface ManagedMemoryPolicy {
  readonly enabled?: boolean;
  /** Retrieve references once per user input (default) or every model turn. */
  readonly mode?: ManagedMemoryMode;
  /** Maximum references requested per retrieval. Defaults to 5. */
  readonly limit?: number;
  /** Maximum estimated tokens for the bounded per-invocation memory block. Defaults to 400. */
  readonly maxTokens?: number;
  /** Fail the run when retrieval or resolution is unavailable; otherwise omit with a warning event. */
  readonly required?: boolean;
}

/** Opaque reference to a selected memory revision. Never carries a raw value. */
export interface ManagedMemoryReference {
  readonly recordId: string;
  readonly category: string;
  readonly key: string;
  readonly generation: number;
  readonly revision: number;
}

/** Journal-safe managed retrieval result: scoped references + budget metadata only. */
export interface ManagedMemoryRetrievalResult {
  readonly id: string;
  readonly forMessageId: string;
  readonly references: readonly ManagedMemoryReference[];
  readonly estimatedTokens?: number;
  readonly truncated?: boolean;
  readonly budgetTokens?: number;
  readonly limit?: number;
}

/** Durable per-message managed retrieval record stored in RunState. */
export interface ManagedMemoryRetrievalRecord extends ManagedMemoryRetrievalResult {
  readonly createdAtMs: number;
}

/** Fresh resolution request made at an uncommitted model-call boundary. */
export interface ManagedMemoryResolveQuery {
  readonly runId: string;
  readonly threadId?: string;
  readonly turn: number;
  readonly identity: RunIdentity;
  readonly forMessageId: string;
  readonly references: readonly ManagedMemoryReference[];
  readonly maxTokens: number;
}

/** Live resolved entry. Raw text lives only in the transient model request. */
export interface ManagedMemoryResolvedEntry {
  readonly reference: ManagedMemoryReference;
  readonly text: string;
  readonly estimatedTokens?: number;
}

export interface ManagedMemoryResolution {
  readonly entries: readonly ManagedMemoryResolvedEntry[];
  readonly droppedReferences?: readonly string[];
}

export interface ManagedMemoryRecallQuery {
  readonly runId: string;
  readonly threadId?: string;
  readonly turn: number;
  readonly identity: RunIdentity;
  readonly queryText: string;
  readonly forMessageId: string;
  readonly limit: number;
  readonly maxTokens: number;
}

export interface MemoryEntry {
  id: string;
  runId?: string;
  threadId?: string;
  tenantId?: string;
  principalId?: string;
  scope?: MemoryScope;
  key?: string;
  content: string;
  metadata?: JsonObject;
  createdAtMs: number;
}

export interface MemoryQuery {
  runId: string;
  threadId?: string;
  identity: RunIdentity;
  queryText: string;
  scope?: MemoryScope;
  limit?: number;
  filter?: JsonObject;
}

export interface KnowledgeSnippet {
  id: string;
  source: string;
  title?: string;
  uri?: string;
  content: string;
  score?: number;
  metadata?: JsonObject;
}

export interface KnowledgeQuery {
  runId: string;
  threadId?: string;
  identity: RunIdentity;
  queryText: string;
  limit?: number;
  filter?: JsonObject;
}

export interface ContextEnrichment {
  id: string;
  forMessageId: string;
  queryText: string;
  memory: readonly MemoryEntry[];
  knowledge: readonly KnowledgeSnippet[];
  createdAtMs: number;
  estimatedTokens: number;
}

export interface Citation {
  id: string;
  source: string;
  title?: string;
  uri?: string;
  score?: number;
}

export interface CompactionRecord {
  summary: string;
  fromMessageId: string;
  toMessageId: string;
  sourceHash: string;
  tokens: number;
  strategy: "deterministic" | "custom";
  createdAtTurn: number;
  /**
   * Safety-relevant format version. Version 2 summaries are framed as
   * completed history and never end with an unbalanced user request. The
   * server must not replay unversioned legacy summaries.
   */
  summaryVersion?: number;
}

export interface RedactionConfig {
  secrets?: readonly string[];
  patterns?: readonly RegExp[];
  replacement?: string;
}

export interface ModelConfig {
  provider?: string;
  model: string;
  temperature?: number;
  maxOutputTokens?: number;
  /**
   * Provider reasoning effort level (`low`, `medium`, `high`, etc.).
   * Omitted means use the provider/model default; never inject a default.
   */
  reasoningEffort?: string;
  contextWindow?: number;
  /**
   * Managed limits for the actual connection in front of this model. When
   * present they override provider capability values.
   */
  maxInputTokens?: number;
  maxRequestBytes?: number;
  maxTools?: number;
  maxMessages?: number;
  /** Versioned input accounting the managed gateway applies. */
  inputAccounting?: InputAccounting;
  cachedContent?: string;
  capabilities?: ModelCapabilities;
  pricing?: ModelPricing;
  timeoutMs?: number;
  retry?: RetryConfig;
  fallbacks?: readonly ModelFallback[];
}

export interface ToolCallRequest {
  callId: string;
  name: string;
  arguments: JsonObject;
}

export type MessagePart =
  | { type: "text"; text: string }
  | { type: "image"; url: string; mimeType?: string; alt?: string }
  | { type: "file"; url: string; mimeType?: string; name?: string }
  | { type: "reasoning"; text: string }
  | { type: "tool-call"; callId: string; name: string; arguments: JsonObject }
  | { type: "tool-result"; callId: string; name: string; content: JsonValue; isError?: boolean };

export type Message =
  | {
      id?: string;
      role: "system";
      content: string;
      parts?: readonly MessagePart[];
    }
  | {
      id?: string;
      role: "summary";
      content: string;
      parts?: readonly MessagePart[];
    }
  | {
      id?: string;
      role: "user";
      content: string;
      parts?: readonly MessagePart[];
    }
  | {
      id?: string;
      role: "assistant";
      content: string;
      parts?: readonly MessagePart[];
      toolCalls?: readonly ToolCallRequest[];
    }
  | {
      id?: string;
      role: "tool";
      /** Persisted with history, separate from untrusted tool data. */
      runtimePreview?: true;
      callId: string;
      toolName: string;
      content: JsonValue;
      isError?: boolean;
    };

export interface UsageMetrics {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  cachedInputTokens?: number;
  reasoningTokens?: number;
  costUsd?: number;
  /** False when the provider response did not include usage telemetry. */
  usageReported?: boolean;
}

export interface RunCounters {
  turns: number;
  toolCalls: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  cachedInputTokens: number;
  costUsd: number;
}

export interface RunInput {
  runId?: string;
  threadId?: string;
  prompt?: string;
  messages?: readonly Message[];
  compaction?: CompactionRecord;
  loadedTools?: readonly string[];
  approvalDecisions?: Readonly<Record<string, ToolApprovalDecision>>;
  metadata?: JsonObject;
}

export type RunFinishReason =
  | "stop"
  | "budget"
  | "max_tokens"
  | "limit"
  | "output_schema"
  | "cancelled";
