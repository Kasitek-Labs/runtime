import type { PendingApproval, RunState, RunStatus } from "./lifecycle.js";
import type {
  JsonObject,
  JsonValue,
  Citation,
  LimitReason,
  RunCounters,
  RunFinishReason,
  ToolCallRequest,
  UsageMetrics,
} from "./types.js";

export type { LimitReason } from "./types.js";
import type { AgentMessage, AgentSessionMode, AgentSessionStatus, ContextFork } from "./orchestration.js";

export type PauseReason =
  | "turn_limit"
  | "token_limit"
  | "cost_limit"
  | "duration_limit"
  | "approval"
  | "crash";

/**
 * Version of the public `RunEvent` shapes.
 *
 * Policy: within a version, changes are additive only (new optional fields,
 * new variants). Removing or renaming a field/variant, or changing a field's
 * meaning, requires bumping this version. Consumers that persist events
 * should record the version alongside them and branch on it when reading.
 */
export const EVENT_SCHEMA_VERSION = 1;

export type ToolEventSource = "builtin" | "mcp" | "subagent";

export interface ToolEventProvenance {
  latencyMs?: number;
  toolSource?: ToolEventSource;
  mcpServerName?: string;
  mcpToolName?: string;
}

export interface ModelCallUsage {
  inputTokens: number | null;
  outputTokens: number | null;
  cachedTokens: number | null;
  reasoningTokens: number | null;
}

export type ModelCostSource = "provider" | "estimated" | "unavailable";

type RunEventBase =
  | {
      type: "run.started";
      runId: string;
      agentId: string;
      timestampMs: number;
    }
  | {
      type: "state.transition";
      runId: string;
      from: RunStatus;
      to: RunStatus;
      turn: number;
    }
  | {
      type: "turn.started";
      runId: string;
      turn: number;
    }
  | {
      type: "step.started";
      runId: string;
      turn: number;
      step: "context" | "model" | "tools";
    }
  | {
      type: "step.completed";
      runId: string;
      turn: number;
      step: "context" | "model" | "tools";
    }
  | {
      type: "message.started";
      runId: string;
      turn: number;
      messageId: string;
      role: "assistant";
    }
  | {
      type: "message.completed";
      runId: string;
      turn: number;
      messageId: string;
      role: "assistant";
      content: string;
      toolCalls: readonly ToolCallRequest[];
    }
  | {
      type: "text.delta";
      runId: string;
      turn: number;
      messageId?: string;
      delta: string;
    }
  | {
      type: "reasoning.delta";
      runId: string;
      turn: number;
      messageId?: string;
      delta: string;
    }
  | {
      type: "tool_call.delta";
      runId: string;
      turn: number;
      index: number;
      callId?: string;
      name?: string;
      argumentsDelta?: string;
    }
  | {
      type: "turn.completed";
      runId: string;
      turn: number;
      usage: UsageMetrics;
    }
  | {
      type: "model.started";
      runId: string;
      turn: number;
      callId: string;
      provider: string;
      requestedModel: string;
      attempt: number;
      timestampMs: number;
    }
  | {
      type: "model.completed";
      runId: string;
      turn: number;
      callId: string;
      provider: string;
      requestedModel: string;
      servedModel: string;
      latencyMs: number;
      finishReason: "stop" | "tool_calls" | "length" | "error";
      usage: ModelCallUsage;
      costUsd: number | null;
      costSource: ModelCostSource;
      retryCount: number;
      timestampMs: number;
    }
  | {
      type: "model.failed";
      runId: string;
      turn: number;
      callId: string;
      provider: string;
      requestedModel: string;
      attempt: number;
      retryable: boolean;
      errorCode: string;
      latencyMs: number;
      timestampMs: number;
    }
  | ({
      type: "tool.requested";
      runId: string;
      turn: number;
      callId: string;
      toolName: string;
      arguments: JsonObject;
    } & ToolEventProvenance)
  | ({
      /**
       * Emitted immediately before a real tool invocation, after authorization,
       * approval and `beforeTool` hooks have cleared the call. This is the only
       * evidence that a tool actually started; `tool.requested` only proves intent
       * and a denied or skipped call never produces `tool.started`.
       *
       * `attempt` is 1 for the first invocation of `callId` and increments for
       * each retry emitted as `tool.retried`.
       */
      type: "tool.started";
      runId: string;
      turn: number;
      callId: string;
      toolName: string;
      attempt: number;
      timestampMs: number;
    } & ToolEventProvenance)
  | ({
      type: "tool.denied";
      runId: string;
      turn: number;
      callId: string;
      toolName: string;
      reason: string;
    } & ToolEventProvenance)
  | ({
      type: "tool.completed";
      runId: string;
      turn: number;
      callId: string;
      toolName: string;
      result: JsonValue;
      isError: boolean;
    } & ToolEventProvenance)
  | {
      type: "tool.truncated";
      runId: string;
      turn: number;
      callId: string;
      toolName: string;
      originalLength: number;
      previewLength: number;
      artifactRef?: string;
    }
  | {
      type: "tool.catalog.loaded";
      runId: string;
      turn: number;
      tools: readonly string[];
    }
  | {
      type: "tool.search";
      runId: string;
      turn: number;
      query: string;
      matches: readonly string[];
    }
  | {
      type: "tool.loaded";
      runId: string;
      turn: number;
      tools: readonly string[];
    }
  | ({
      type: "tool.timed_out";
      runId: string;
      turn: number;
      callId: string;
      toolName: string;
      timeoutMs: number;
    } & ToolEventProvenance)
  | ({
      type: "tool.retried";
      runId: string;
      turn: number;
      callId: string;
      toolName: string;
      attempt: number;
      delayMs: number;
      reason: string;
    } & ToolEventProvenance)
  | {
      type: "run.steered";
      runId: string;
      turn: number;
      message: string;
      skippedCallIds: readonly string[];
    }
  | {
      type: "run.followup_queued";
      runId: string;
      turn: number;
      message: string;
      queueLength: number;
    }
  | {
      type: "context.maintained";
      runId: string;
      turn: number;
      prunedToolOutputs: number;
      tokensBefore: number;
      tokensAfter: number;
    }
  | {
      type: "context.compacted";
      runId: string;
      turn: number;
      droppedTurns: number;
      prunedToolOutputs: number;
      tokensBefore: number;
      tokensAfter: number;
      summary: boolean;
      strategy?: "llm" | "deterministic-fallback";
      truncated?: boolean;
    }
  | {
      type: "context.usage";
      runId: string;
      turn: number;
      contextWindow: number;
      effectiveContextWindow?: number;
      costWindowRatio?: number;
      windowSource?: "model" | "context" | "legacy" | "default" | "none";
      usableTokens: number;
      estimatedInputTokens: number;
      usageRatio: number;
      trigger: "none" | "maintenance" | "background" | "compact" | "hard_cap";
    }
  | {
      /**
       * Versioned per-request budget diagnostic. Payloads never contain
       * prompts, raw schemas, tool outputs or credentials: only counts.
       */
      type: "context.budget";
      version: 1;
      runId: string;
      turn: number;
      /** Effective hard input-token limit applied to this request. */
      limit: number;
      estimatedInputTokens: number;
      toolTokens: number;
      /** Number of provider-facing tool schemas in this request. */
      activeTools: number;
      /** Number of authorized tools removed to fit. */
      evictedTools: number;
      limitSource?:
        | "model"
        | "context"
        | "legacy"
        | "default"
        | "none"
        | "gateway"
        | "request-bytes"
        | "tool-count";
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
  | {
      type: "context.retrieval_failed";
      runId: string;
      turn: number;
      messageId: string;
      reason: string;
      required: boolean;
    }
  | {
      type: "context.managed_memory_retrieved";
      runId: string;
      turn: number;
      messageId: string;
      retrievalId: string;
      referenceCount: number;
      truncated?: boolean;
      required: boolean;
    }
  | {
      type: "context.managed_memory_resolved";
      runId: string;
      turn: number;
      messageId: string;
      retrievalId: string;
      resolvedCount: number;
      droppedCount: number;
      estimatedTokens: number;
      required: boolean;
    }
  | {
      type: "context.managed_memory_failed";
      runId: string;
      turn: number;
      messageId: string;
      phase: "retrieve" | "resolve";
      reason: string;
      required: boolean;
    }
  | {
      type: "context.retrieval";
      runId: string;
      turn: number;
      enrichmentId: string;
      messageId: string;
      memoryCount: number;
      knowledgeCount: number;
      estimatedTokens: number;
    }
  | {
      type: "run.limit_approaching";
      runId: string;
      turn: number;
      reason: LimitReason;
      remaining: number;
      internal?: true;
    }
  | {
      type: "run.wrapup_started";
      runId: string;
      turn: number;
      reason: LimitReason;
      internal?: true;
    }
  | {
      type: "run.paused";
      runId: string;
      turn: number;
      reason: PauseReason;
      counters: RunCounters;
      internal?: true;
    }
  | {
      type: "memory.written";
      runId: string;
      turn: number;
      id: string;
      scope: "run" | "thread" | "principal";
      key?: string;
    }
  | {
      type: "run.auto_continued";
      runId: string;
      turn: number;
      reason: string;
      count: number;
      extension: number;
      internal?: true;
    }
  | {
      type: "run.retried";
      runId: string;
      turn: number;
      attempt: number;
      delayMs: number;
      reason: string;
    }
  | {
      type: "run.fallback";
      runId: string;
      turn: number;
      fromModel: string;
      toModel: string;
      reason: string;
    }
  | {
      type: "output.invalid";
      runId: string;
      turn: number;
      attempt: number;
      issues: readonly { path: string; message: string }[];
    }
  | {
      type: "run.delegated";
      runId: string;
      parentRunId: string;
      childRunId: string;
      childAgentId: string;
      turn: number;
    }
  | {
      type: "run.waiting";
      runId: string;
      pendingApprovals: PendingApproval[];
    }
  | {
      type: "approval.requested";
      runId: string;
      turn: number;
      request: PendingApproval;
    }
  | {
      type: "approval.decided";
      runId: string;
      turn: number;
      requestId: string;
      approved: boolean;
      scope?: string;
      reason?: string;
      autoReviewed?: boolean;
      decidedBy?: string;
    }
  | {
      type: "approval.expired";
      runId: string;
      turn: number;
      requestId: string;
    }
  | {
      type: "session.spawned";
      runId: string;
      rootSessionId: string;
      sessionId: string;
      parentSessionId?: string;
      agentId: string;
      mode: AgentSessionMode;
      depth: number;
    }
  | {
      type: "session.budget_reserved";
      runId: string;
      sessionId: string;
      tokens: number;
    }
  | {
      type: "session.budget_released";
      runId: string;
      sessionId: string;
      tokens: number;
    }
  | {
      type: "session.status";
      runId: string;
      sessionId: string;
      status: AgentSessionStatus;
    }
  | {
      type: "session.progress";
      runId: string;
      sessionId: string;
      message: AgentMessage;
    }
  | {
      type: "session.question";
      runId: string;
      sessionId: string;
      message: AgentMessage;
    }
  | {
      type: "session.answer";
      runId: string;
      sessionId: string;
      message: AgentMessage;
    }
  | {
      type: "session.result";
      runId: string;
      sessionId: string;
      message: AgentMessage;
    }
  | {
      type: "session.approval_required";
      runId: string;
      sessionId: string;
      pendingApprovals: PendingApproval[];
    }
  | {
      type: "session.error";
      runId: string;
      sessionId: string;
      message: string;
    }
  | {
      type: "session.message";
      runId: string;
      sessionId: string;
      message: AgentMessage;
    }
  | {
      type: "session.handoff";
      runId: string;
      handoffId: string;
      fromSessionId: string;
      toAgentId: string;
      context: ContextFork;
    }
  | {
      type: "session.closed";
      runId: string;
      sessionId: string;
    }
  | {
      type: "run.handoff";
      runId: string;
      fromAgentId: string;
      toAgentId: string;
      reason?: string;
      context: ContextFork;
      returnToParent?: boolean;
    }
  | {
      type: "run.completed";
      runId: string;
      output: string;
      finishReason: RunFinishReason;
      counters: RunCounters;
      citations?: readonly Citation[];
    }
  | {
      type: "run.failed";
      runId: string;
      code: string;
      message: string;
      counters: RunCounters;
    }
  | {
      type: "run.cancelled";
      runId: string;
      reason: string;
      counters: RunCounters;
    };

/**
 * A public run event. `schemaVersion` is stamped at emission time with
 * {@link EVENT_SCHEMA_VERSION}; it is optional in the type so events
 * constructed by hand (tests, adapters) remain valid without it.
 */
export type RunEvent = RunEventBase & { schemaVersion?: number };

export type RunOutcome =
  | {
      status: "Completed";
      runId: string;
      output: string;
      finishReason: RunFinishReason;
      counters: RunCounters;
      citations?: readonly Citation[];
      state: RunState;
    }
  | {
      status: "Paused";
      runId: string;
      reason: PauseReason;
      counters: RunCounters;
      internal: true;
      state: RunState;
    }
  | {
      status: "Handoff";
      runId: string;
      toAgentId: string;
      reason?: string;
      context: ContextFork;
      returnToParent?: boolean;
      input?: import("./types.js").RunInput;
      counters: RunCounters;
      state: RunState;
    }
  | {
      status: "Waiting";
      runId: string;
      pendingApprovals: PendingApproval[];
      counters: RunCounters;
      state: RunState;
    }
  | {
      status: "Cancelled";
      runId: string;
      reason: string;
      counters: RunCounters;
      state: RunState;
    }
  | {
      status: "Failed";
      runId: string;
      error: {
        code: string;
        message: string;
        retryable: boolean;
      };
      counters: RunCounters;
      state: RunState;
    };
