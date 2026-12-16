import type {
  AgentDefinition,
  ApprovalReviewer,
  ApprovalStore,
  ExecutionAdapter,
  JsonSchema,
  ModelProviderPort,
  RunCounters,
  RunEvent,
  RunIdentity,
  RunInput,
  RunLimits,
  RunOutcome,
} from "../contracts/index.js";
import { PolicyViolationError } from "../contracts/index.js";
import { narrowChildIdentity, validateJsonSchema } from "../policy/index.js";
import { executeAgentRun } from "./coordinator.js";

/**
 * Bounded typed agent step (AGT-33).
 *
 * Runs one typed extraction step through the existing coordinator with a
 * bounded turn/tool/token budget and a forced output schema. If the agent
 * hands off to another agent, the step follows the handoff using the existing
 * handoff context builder, narrows grants to the intersection with the
 * caller's authority, preserves remaining limits and stops after
 * `maxHandoffs`. The step never returns a success value that failed schema
 * validation and never continues past an approval suspension.
 */
export interface TypedAgentStepParams {
  stepId: string;
  agent: AgentDefinition;
  input: RunInput;
  identity: RunIdentity;
  outputSchema: JsonSchema;
  model: ModelProviderPort;
  executionAdapter: ExecutionAdapter;
  /** Step budget. Combined with the agent limits by taking the tighter bound. */
  limits?: RunLimits;
  /**
   * Maximum number of handoff transitions followed inside this step.
   * Defaults to 1.
   */
  maxHandoffs?: number;
  /** Agents reachable via handoff, keyed by agent id (or a resolver). */
  handoffs?: Readonly<Record<string, AgentDefinition>> | ((agentId: string) => AgentDefinition | undefined);
  /**
   * Optional grant subset each handoff target may receive. Grants outside the
   * caller's own identity are rejected before the target agent runs.
   */
  handoffGrants?: Readonly<Record<string, readonly string[]>>;
  approvalStore?: ApprovalStore;
  approvalReviewer?: ApprovalReviewer;
  signal?: AbortSignal;
  onEvent?: (event: RunEvent) => void;
  deps?: unknown;
}

export interface TypedAgentStepSuccess {
  ok: true;
  stepId: string;
  agentId: string;
  data: Record<string, unknown>;
  raw: string;
  handoffs: Array<{ from: string; to: string; reason?: string }>;
  counters: RunCounters;
  outcome: Extract<RunOutcome, { status: "Completed" }>;
}

export interface TypedAgentStepFailure {
  ok: false;
  stepId: string;
  agentId: string;
  code:
    | "INVALID_TYPED_OUTPUT"
    | "BUDGET_EXCEEDED"
    | "HANDOFF_LIMIT_EXCEEDED"
    | "HANDOFF_TARGET_NOT_FOUND"
    | "GRANT_ESCALATION_BLOCKED"
    | "APPROVAL_REQUIRED"
    | "STEP_CANCELLED"
    | "RUN_FAILED";
  message: string;
  issues?: readonly { path: string; message: string }[];
  handoffs: Array<{ from: string; to: string; reason?: string }>;
  counters: RunCounters;
  outcome?: RunOutcome;
}

export type TypedAgentStepResult = TypedAgentStepSuccess | TypedAgentStepFailure;

function emptyCounters(): RunCounters {
  return {
    turns: 0,
    toolCalls: 0,
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    cachedInputTokens: 0,
    costUsd: 0,
  };
}

function addCounters(target: RunCounters, source: RunCounters): void {
  target.turns += source.turns;
  target.toolCalls += source.toolCalls;
  target.inputTokens += source.inputTokens;
  target.outputTokens += source.outputTokens;
  target.totalTokens += source.totalTokens;
  target.cachedInputTokens += source.cachedInputTokens;
  target.costUsd += source.costUsd;
}

function minBound(a?: number, b?: number): number | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  return Math.min(a, b);
}

function mergeLimits(a?: RunLimits, b?: RunLimits): RunLimits | undefined {
  if (!a && !b) return undefined;
  const left = a ?? {};
  const right = b ?? {};
  return {
    maxTurns: minBound(left.maxTurns, right.maxTurns),
    maxToolCalls: minBound(left.maxToolCalls, right.maxToolCalls),
    maxConcurrentTools: minBound(left.maxConcurrentTools, right.maxConcurrentTools),
    maxDurationMs: minBound(left.maxDurationMs, right.maxDurationMs),
    wrapUpAtRemainingTurns: minBound(left.wrapUpAtRemainingTurns, right.wrapUpAtRemainingTurns),
    maxInputTokens: minBound(left.maxInputTokens, right.maxInputTokens),
    maxOutputTokens: minBound(left.maxOutputTokens, right.maxOutputTokens),
    maxTotalTokens: minBound(left.maxTotalTokens, right.maxTotalTokens),
    maxCostUsd: minBound(left.maxCostUsd, right.maxCostUsd),
    maxLoadedTools: minBound(left.maxLoadedTools, right.maxLoadedTools),
  };
}

function remainingLimits(base: RunLimits, used: RunCounters, startedAtMs: number): RunLimits {
  return {
    maxTurns: base.maxTurns !== undefined ? Math.max(0, base.maxTurns - used.turns) : undefined,
    maxToolCalls:
      base.maxToolCalls !== undefined ? Math.max(0, base.maxToolCalls - used.toolCalls) : undefined,
    maxConcurrentTools: base.maxConcurrentTools,
    maxDurationMs:
      base.maxDurationMs !== undefined
        ? Math.max(0, base.maxDurationMs - (Date.now() - startedAtMs))
        : undefined,
    wrapUpAtRemainingTurns: base.wrapUpAtRemainingTurns,
    maxInputTokens:
      base.maxInputTokens !== undefined ? Math.max(0, base.maxInputTokens - used.inputTokens) : undefined,
    maxOutputTokens:
      base.maxOutputTokens !== undefined
        ? Math.max(0, base.maxOutputTokens - used.outputTokens)
        : undefined,
    maxTotalTokens:
      base.maxTotalTokens !== undefined ? Math.max(0, base.maxTotalTokens - used.totalTokens) : undefined,
    maxCostUsd: base.maxCostUsd !== undefined ? Math.max(0, base.maxCostUsd - used.costUsd) : undefined,
    maxLoadedTools: base.maxLoadedTools,
  };
}

function parseTypedOutput(
  raw: string,
  schema: JsonSchema,
): { ok: true; data: Record<string, unknown> } | { ok: false; message: string; issues: Array<{ path: string; message: string }> } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {
      ok: false,
      message: "typed step output is not valid JSON",
      issues: [{ path: "$", message: "Output is not valid JSON" }],
    };
  }
  const validation = validateJsonSchema(parsed, schema);
  if (!validation.valid) {
    return {
      ok: false,
      message: "typed step output did not match the step output schema",
      issues: validation.issues.map((issue) => ({ path: issue.path, message: issue.message })),
    };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return {
      ok: false,
      message: "typed step output must be a JSON object",
      issues: [{ path: "$", message: "typed step output must be an object" }],
    };
  }
  return { ok: true, data: parsed as Record<string, unknown> };
}

export async function runTypedAgentStep(params: TypedAgentStepParams): Promise<TypedAgentStepResult> {
  const counters = emptyCounters();
  const handoffs: Array<{ from: string; to: string; reason?: string }> = [];
  const startedAtMs = Date.now();
  const maxHandoffs = Math.max(0, params.maxHandoffs ?? 1);
  const baseLimits: RunLimits = mergeLimits(params.agent.limits, params.limits) ?? {};
  // Bound the step even when the caller and agent omit a turn budget.
  if (baseLimits.maxTurns === undefined) baseLimits.maxTurns = 4;
  let currentAgent = params.agent;
  let currentInput = params.input;
  let currentIdentity = params.identity;

  for (;;) {
    const failing = (
      code: TypedAgentStepFailure["code"],
      message: string,
      extra: { issues?: readonly { path: string; message: string }[]; outcome?: RunOutcome } = {},
    ): TypedAgentStepFailure => ({
      ok: false,
      stepId: params.stepId,
      agentId: currentAgent.id,
      code,
      message,
      ...(extra.issues ? { issues: extra.issues } : {}),
      handoffs: [...handoffs],
      counters: { ...counters },
      ...(extra.outcome ? { outcome: extra.outcome } : {}),
    });

    const remaining = remainingLimits(baseLimits, counters, startedAtMs);
    const effectiveLimits = mergeLimits(remaining, currentAgent.limits) ?? remaining;
    const agentForRun: AgentDefinition = {
      ...currentAgent,
      outputSchema: params.outputSchema,
      limits: effectiveLimits,
    };
    let outcome: RunOutcome;
    try {
      outcome = await executeAgentRun({
        agent: agentForRun,
        input: currentInput,
        identity: currentIdentity,
        model: params.model,
        executionAdapter: params.executionAdapter,
        ...(params.approvalStore ? { approvalStore: params.approvalStore } : {}),
        ...(params.approvalReviewer ? { approvalReviewer: params.approvalReviewer } : {}),
        ...(params.signal ? { signal: params.signal } : {}),
        ...(params.onEvent ? { onEvent: params.onEvent } : {}),
        ...(params.deps !== undefined ? { deps: params.deps } : {}),
      });
    } catch (error) {
      return failing(
        error instanceof PolicyViolationError ? "GRANT_ESCALATION_BLOCKED" : "RUN_FAILED",
        error instanceof Error ? error.message : String(error),
      );
    }
    addCounters(counters, outcome.counters);

    if (outcome.status === "Completed") {
      const parsed = parseTypedOutput(outcome.output, params.outputSchema);
      if (!parsed.ok) {
        return failing("INVALID_TYPED_OUTPUT", parsed.message, { issues: parsed.issues, outcome });
      }
      return {
        ok: true,
        stepId: params.stepId,
        agentId: currentAgent.id,
        data: parsed.data,
        raw: outcome.output,
        handoffs: [...handoffs],
        counters: { ...counters },
        outcome,
      };
    }
    if (outcome.status === "Handoff") {
      if (handoffs.length + 1 > maxHandoffs) {
        return failing(
          "HANDOFF_LIMIT_EXCEEDED",
          `typed step "${params.stepId}" exceeded maxHandoffs (${maxHandoffs}) at handoff to "${outcome.toAgentId}"`,
          { outcome },
        );
      }
      const resolver = params.handoffs;
      const target =
        typeof resolver === "function" ? resolver(outcome.toAgentId) : resolver?.[outcome.toAgentId];
      if (!target) {
        return failing(
          "HANDOFF_TARGET_NOT_FOUND",
          `handoff target agent "${outcome.toAgentId}" is not available to typed step "${params.stepId}"`,
          { outcome },
        );
      }
      const allowedGrants = params.handoffGrants?.[outcome.toAgentId];
      let nextIdentity: RunIdentity;
      try {
        nextIdentity = narrowChildIdentity(params.identity, allowedGrants);
      } catch (error) {
        return failing(
          "GRANT_ESCALATION_BLOCKED",
          error instanceof Error ? error.message : String(error),
          { outcome },
        );
      }
      handoffs.push({
        from: currentAgent.id,
        to: outcome.toAgentId,
        ...(outcome.reason !== undefined ? { reason: outcome.reason } : {}),
      });
      currentAgent = target;
      currentIdentity = nextIdentity;
      currentInput = outcome.input ?? { messages: [] };
      continue;
    }
    if (outcome.status === "Waiting") {
      return failing(
        "APPROVAL_REQUIRED",
        `typed step "${params.stepId}" paused for approval; an approval suspension cannot return a typed success`,
        { outcome },
      );
    }
    if (outcome.status === "Cancelled") {
      return failing("STEP_CANCELLED", outcome.reason || "typed step was cancelled", { outcome });
    }
    if (outcome.status === "Paused") {
      if (outcome.reason === "approval") {
        return failing("APPROVAL_REQUIRED", `typed step "${params.stepId}" paused for approval`, { outcome });
      }
      return failing(
        "BUDGET_EXCEEDED",
        `typed step "${params.stepId}" paused at its configured budget (${outcome.reason})`,
        { outcome },
      );
    }
    if (outcome.status === "Failed") {
      const code: TypedAgentStepFailure["code"] =
        outcome.error.code === "BUDGET_EXCEEDED"
          ? "BUDGET_EXCEEDED"
          : outcome.error.code === "OUTPUT_VALIDATION_FAILED"
            ? "INVALID_TYPED_OUTPUT"
            : outcome.error.code === "POLICY_VIOLATION"
              ? "GRANT_ESCALATION_BLOCKED"
              : "RUN_FAILED";
      return failing(code, outcome.error.message, { outcome });
    }
    const unexpected = outcome as { status?: string };
    return failing("RUN_FAILED", `typed step ended in unexpected status "${String(unexpected.status)}"`, { outcome });
  }
}
