import { StateTransitionError } from "./errors.js";
import type {
  Citation,
  CompactionRecord,
  ContextEnrichment,
  JsonObject,
  LimitReason,
  ManagedMemoryRetrievalRecord,
  Message,
  RunCounters,
  RunFinishReason,
} from "./types.js";

export type RunStatus =
  | "Created"
  | "Preparing"
  | "BuildingContext"
  | "CallingModel"
  | "ExecutingActions"
  | "Waiting"
  | "Paused"
  | "Handoff"
  | "Completed"
  | "Failed"
  | "Cancelled";

export const TERMINAL_RUN_STATUSES: ReadonlySet<RunStatus> = new Set([
  "Handoff",
  "Completed",
  "Failed",
  "Cancelled",
]);

export const ACTIVE_RUN_STATUSES: ReadonlySet<RunStatus> = new Set([
  "Created",
  "Preparing",
  "BuildingContext",
  "CallingModel",
  "ExecutingActions",
  "Waiting",
  "Paused",
  "Handoff",
]);

export const ALLOWED_TRANSITIONS: Readonly<Record<RunStatus, readonly RunStatus[]>> = {
  Created: ["Preparing", "Cancelled", "Failed"],
  Preparing: ["BuildingContext", "Cancelled", "Failed"],
  BuildingContext: ["CallingModel", "Cancelled", "Failed", "Paused"],
  CallingModel: [
    "Completed",
    "BuildingContext",
    "ExecutingActions",
    "Waiting",
    "Paused",
    "Handoff",
    "Failed",
    "Cancelled",
  ],
  ExecutingActions: [
    "BuildingContext",
    "Waiting",
    "Paused",
    "Handoff",
    "Failed",
    "Cancelled",
  ],
  Waiting: ["ExecutingActions", "BuildingContext", "Paused", "Handoff", "Failed", "Cancelled"],
  Paused: ["BuildingContext", "ExecutingActions", "Handoff", "Cancelled", "Failed"],
  Handoff: [],
  Completed: [],
  Failed: [],
  Cancelled: [],
};

export function isTerminalStatus(status: RunStatus): boolean {
  return TERMINAL_RUN_STATUSES.has(status);
}

export function canTransitionRunStatus(from: RunStatus, to: RunStatus): boolean {
  return ALLOWED_TRANSITIONS[from].includes(to);
}

export function transitionRunStatus(from: RunStatus, to: RunStatus): RunStatus {
  if (!canTransitionRunStatus(from, to)) {
    throw new StateTransitionError(from, to);
  }
  return to;
}

export interface PendingApproval {
  opId: string;
  requestId?: string;
  agentId?: string;
  sessionId?: string;
  callId: string;
  toolName: string;
  displayName?: string;
  source?: import("./approvals.js").ToolSource;
  connectionId?: string;
  target?: string;
  risk?: import("./approvals.js").ToolRisk;
  arguments: JsonObject;
  actionIndex: number;
  turn: number;
  reason?: string;
  fingerprint?: string;
  policyMode?: import("./approvals.js").ApprovalMode;
  matchedRuleId?: string;
  scopes?: readonly import("./approvals.js").ApprovalScope[];
  createdAtMs?: number;
  expiresAtMs?: number;
  approvalsRequired?: number;
  escalation?: import("./approvals.js").ApprovalEscalation;
  /** Resolved internally (auto-review or sticky scope) and executed on resume. */
  resolved?: boolean;
  decision?: import("./approvals.js").ToolApprovalDecision;
}

export interface RunStateErrorRecord {
  code: string;
  message: string;
}

export interface RunState {
  schemaVersion: 2;
  runId: string;
  threadId?: string;
  agentId?: string;
  agentVersion?: string;
  status: RunStatus;
  turn: number;
  messages: Message[];
  counters: RunCounters;
  pendingApprovals?: PendingApproval[];
  /** Sticky approval decisions keyed by approval scope. */
  approvalDecisions?: Record<string, import("./approvals.js").ToolApprovalDecision>;
  /** Catalog tool names that were loaded in this run. Rehydrated on resume. */
  loadedTools?: string[];
  finalOutput?: string;
  finishReason?: RunFinishReason;
  /** The limit that forced the run into wrap-up, when applicable. */
  wrapUpReason?: LimitReason;
  error?: RunStateErrorRecord;
  compaction?: CompactionRecord;
  enrichments?: ContextEnrichment[];
  /** Journal-safe managed memory references; never contains resolved values. */
  managedMemoryRetrievals?: ManagedMemoryRetrievalRecord[];
  citations?: Citation[];
  createdAtMs: number;
  updatedAtMs?: number;
}

export function createInitialRunState(
  runId: string,
  messages: Message[],
  options: {
    threadId?: string;
    agentId?: string;
    agentVersion?: string;
    now?: number;
  } = {},
): RunState {
  const now = options.now ?? Date.now();
  return {
    schemaVersion: 2,
    runId,
    ...(options.threadId !== undefined ? { threadId: options.threadId } : {}),
    ...(options.agentId !== undefined ? { agentId: options.agentId } : {}),
    ...(options.agentVersion !== undefined ? { agentVersion: options.agentVersion } : {}),
    status: "Created",
    turn: 0,
    messages,
    counters: {
      turns: 0,
      toolCalls: 0,
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      cachedInputTokens: 0,
      costUsd: 0,
    },
    createdAtMs: now,
    updatedAtMs: now,
  };
}
