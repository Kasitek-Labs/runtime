export class RuntimeError extends Error {
  readonly code: string;
  readonly retryable: boolean;
  readonly details?: Record<string, unknown>;

  constructor(
    code: string,
    message: string,
    options: { retryable?: boolean; details?: Record<string, unknown>; cause?: unknown } = {},
  ) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = new.target.name;
    this.code = code;
    this.retryable = options.retryable ?? false;
    this.details = options.details;
  }
}

export class RetryableOperationError extends RuntimeError {
  constructor(message: string, details?: Record<string, unknown>, cause?: unknown) {
    super("RETRYABLE_OPERATION_ERROR", message, { retryable: true, details, cause });
  }
}

/**
 * A tool executed but failed in a way the model can understand and correct.
 * The message is returned to the model as the tool result.
 */
export class ToolExecutionError extends RuntimeError {
  constructor(message: string, details?: Record<string, unknown>) {
    super("TOOL_EXECUTION_ERROR", message, { retryable: false, details });
  }
}

export class TerminalRunError extends RuntimeError {
  constructor(message: string, details?: Record<string, unknown>, cause?: unknown) {
    super("TERMINAL_RUN_ERROR", message, { retryable: false, details, cause });
  }
}

export class PolicyViolationError extends RuntimeError {
  constructor(message: string, details?: Record<string, unknown>) {
    super("POLICY_VIOLATION", message, { retryable: false, details });
  }
}

export class BudgetExceededError extends RuntimeError {
  constructor(message: string, details?: Record<string, unknown>) {
    super("BUDGET_EXCEEDED", message, { retryable: false, details });
  }
}

export class ValidationError extends RuntimeError {
  constructor(message: string, details?: Record<string, unknown>) {
    super("VALIDATION_ERROR", message, { retryable: false, details });
  }
}

export class StateTransitionError extends RuntimeError {
  constructor(from: string, to: string) {
    super("INVALID_STATE_TRANSITION", `Illegal RunState transition: ${from} -> ${to}`, {
      retryable: false,
      details: { from, to },
    });
  }
}

export class RunCancelledError extends RuntimeError {
  constructor(message = "Run cancelled") {
    super("RUN_CANCELLED", message, { retryable: false });
  }
}

export class ReplayCrashError extends RuntimeError {
  readonly opId: string;
  readonly phase: "before_commit" | "after_commit";

  constructor(opId: string, phase: "before_commit" | "after_commit") {
    super("REPLAY_CRASH_INJECTED", `Simulated crash ${phase} at operation ${opId}`, {
      retryable: true,
      details: { opId, phase },
    });
    this.opId = opId;
    this.phase = phase;
  }
}

export class ApprovalSuspensionSignal extends RuntimeError {
  readonly opId: string;

  constructor(opId: string, message = `Run suspended waiting for approval on ${opId}`) {
    super("APPROVAL_SUSPENDED", message, { retryable: false, details: { opId } });
    this.opId = opId;
  }
}

export class ContextWindowExceededError extends RuntimeError {
  constructor(message: string, details?: Record<string, unknown>) {
    super("CONTEXT_WINDOW_EXCEEDED", message, { retryable: true, details });
  }
}

export class OutputValidationError extends RuntimeError {
  readonly issues: readonly { path: string; message: string }[];

  constructor(
    message: string,
    issues: readonly { path: string; message: string }[],
  ) {
    super("OUTPUT_VALIDATION_FAILED", message, {
      retryable: false,
      details: { issues },
    });
    this.issues = issues;
  }
}

export class ModelRetryExhaustedError extends RuntimeError {
  constructor(message: string, details?: Record<string, unknown>, cause?: unknown) {
    super("MODEL_RETRY_EXHAUSTED", message, { retryable: true, details, cause });
  }
}

export class ManagedMemoryUnavailableError extends RuntimeError {
  constructor(message = "Managed memory is unavailable", cause?: unknown) {
    super("MANAGED_MEMORY_UNAVAILABLE", message, { retryable: false, cause });
  }
}

export class ResumeStateError extends RuntimeError {
  constructor(message: string, details?: Record<string, unknown>) {
    super("RESUME_STATE_INVALID", message, { retryable: false, details });
  }
}

/**
 * Required content (instructions, current task, required tool pairs) cannot
 * fit inside every known route limit even after safe projection and bounded
 * recovery. The request is never dispatched.
 */
export class ContextBudgetExceededError extends RuntimeError {
  constructor(
    message: string,
    details: {
      limit?: number;
      estimatedInputTokens: number;
      toolTokens?: number;
      maxRequestBytes?: number;
      requestBytes?: number;
      requiredTools?: readonly string[];
      recovery?: string;
    },
  ) {
    super("CONTEXT_BUDGET_EXCEEDED", message, {
      retryable: false,
      details: { ...details },
    });
  }
}


/**
 * Registry of every error code the runtime can emit.
 *
 * Policy: a code, once published, is never reused for a different meaning
 * and never removed within a major line. Removal happens only in a major
 * release, after deprecation. Additive entries are safe in minor releases.
 * `since` records the first version each code appeared in.
 */
export interface ErrorCodeInfo {
  /** Default retryable flag for errors carrying this code. */
  retryable: boolean;
  /** Human-readable meaning of the code. */
  description: string;
  /** First runtime version that emitted this code. */
  since: string;
}

export const ERROR_CODE_REGISTRY = {
  APPROVAL_SUSPENDED: { retryable: false, description: "Run suspended waiting for human approval", since: "0.1.0" },
  BUDGET_EXCEEDED: { retryable: false, description: "Run exceeded its cost/token/time budget", since: "0.1.0" },
  CONTEXT_WINDOW_EXCEEDED: { retryable: true, description: "Context exceeded the model's window", since: "0.1.0" },
  CONTEXT_BUDGET_EXCEEDED: { retryable: false, description: "Required request content cannot fit every known route limit", since: "0.1.0" },
  HANDOFF_LOOP: { retryable: false, description: "Agents handed off in a loop", since: "0.1.0" },
  HANDOFF_REQUESTED: { retryable: false, description: "Agent requested a handoff to another agent", since: "0.1.0" },
  INVALID_STATE_TRANSITION: { retryable: false, description: "Illegal run-state transition attempted", since: "0.1.0" },
  MAILBOX_FULL: { retryable: false, description: "Agent session mailbox is full", since: "0.1.0" },
  MANAGED_MEMORY_UNAVAILABLE: { retryable: false, description: "Required managed memory retrieval or resolution failed", since: "0.1.0" },
  MODEL_RETRY_EXHAUSTED: { retryable: true, description: "Model retries exhausted", since: "0.1.0" },
  OUTPUT_VALIDATION_FAILED: { retryable: false, description: "Model output failed schema validation", since: "0.1.0" },
  POLICY_VIOLATION: { retryable: false, description: "Operation denied by policy", since: "0.1.0" },
  REPLAY_CRASH_INJECTED: { retryable: true, description: "Simulated crash injected by the replay test adapter", since: "0.1.0" },
  RESUME_STATE_INVALID: { retryable: false, description: "Resume requested from invalid run state", since: "0.1.0" },
  RETRYABLE_OPERATION_ERROR: { retryable: true, description: "Operation failed in a retryable way", since: "0.1.0" },
  RUN_CANCELLED: { retryable: false, description: "Run was cancelled", since: "0.1.0" },
  SESSION_LIMIT_EXCEEDED: { retryable: false, description: "Agent session limit exceeded", since: "0.1.0" },
  TERMINAL_RUN_ERROR: { retryable: false, description: "Unrecoverable run failure", since: "0.1.0" },
  TOOL_EXECUTION_ERROR: { retryable: false, description: "Tool executed but failed in a model-correctable way", since: "0.1.0" },
  UNKNOWN_SESSION: { retryable: false, description: "Referenced session does not exist", since: "0.1.0" },
  VALIDATION_ERROR: { retryable: false, description: "Input or configuration failed validation", since: "0.1.0" },
  A2A_TASK_FAILED: { retryable: false, description: "Remote A2A task reported failure", since: "0.1.0" },
  UNEXPECTED_TERMINATION: { retryable: false, description: "Agent loop exited unexpectedly", since: "0.1.0" },
} as const satisfies Record<string, ErrorCodeInfo>;

/** Every error code the runtime can emit. */
export type ErrorCode = keyof typeof ERROR_CODE_REGISTRY;

/** Look up registry metadata for an error code, if registered. */
export function getErrorCodeInfo(code: string): ErrorCodeInfo | undefined {
  return (ERROR_CODE_REGISTRY as Record<string, ErrorCodeInfo>)[code];
}
