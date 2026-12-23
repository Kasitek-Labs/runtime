import {
  ApprovalSuspensionSignal,
  BudgetExceededError,
  HandoffSignal,
  PolicyViolationError,
  ReplayCrashError,
  RunCancelledError,
  TerminalRunError,
  ToolExecutionError,
  ValidationError,
  type ApprovalDecision,
  type ApprovalEvaluation,
  type ApprovalRequest,
  type JsonObject,
  type JsonValue,
  type PendingApproval,
  type RunOutcome,
  type ToolCallRequest,
  type ToolDefinition,
  type ToolApprovalDecision,
  type ToolApprovalRequest,
} from "../contracts/index.js";
import {
  approvalFingerprint,
  approvalIdempotencyKey,
  approvalScopeKey,
  approvalScopesFor,
  assertNotAborted,
  authorizeTool,
  evaluateApproval,
  validateJsonSchema,
} from "../policy/index.js";
import { buildApprovalOpId, buildToolOpId } from "./op-id.js";
import {
  SteerInterruptSignal,
  createStepSignal,
  flushPendingSteers,
  markToolRequested,
  markToolStarted,
  recordApprovalDenial,
  recordToolResult,
  setRunStatus,
  startTelemetrySpan,
  toErrorMessage,
  toolLatencyMs,
  toolProvenanceFor,
  type RunSession,
} from "./run-context.js";

function toolCallKey(call: ToolCallRequest): string {
  return `${call.name}:${JSON.stringify(call.arguments)}`;
}

function isFatalToolError(err: unknown): boolean {
  return (
    err instanceof RunCancelledError ||
    err instanceof TerminalRunError ||
    err instanceof PolicyViolationError ||
    err instanceof BudgetExceededError ||
    err instanceof HandoffSignal ||
    err instanceof ReplayCrashError
  );
}

type PreflightEntry =
  | {
      kind: "immediate_error";
      toolCall: ToolCallRequest;
      actionIndex: number;
      content: JsonValue;
      /**
       * A cacheable failure is permanent for this run, so an identical retry
       * must reuse the recorded result instead of executing again. A tool that
       * is merely "not loaded yet" is recoverable: `search_tools` can activate
       * it and the same call must then be allowed to run.
       */
      cacheable: boolean;
    }
  | {
      kind: "ready";
      toolCall: ToolCallRequest;
      actionIndex: number;
      tool: ToolDefinition;
      requiresApproval: boolean;
      evaluation: ApprovalEvaluation;
      editedArguments?: JsonObject;
    };

function preflightAction(
  session: RunSession,
  toolCall: ToolCallRequest,
  actionIndex: number,
  alreadyApproved: boolean,
): PreflightEntry {
  const { runId, state, agent, identity, toolMap } = session;
  const tool = toolMap.get(toolCall.name);

  if (!alreadyApproved) {
    markToolRequested(session, toolCall.callId);
    session.emit({
      type: "tool.requested",
      runId,
      turn: state.turn,
      callId: toolCall.callId,
      toolName: toolCall.name,
      arguments: toolCall.arguments,
      ...toolProvenanceFor(tool),
    });
  }

  if (!tool) {
    const inCatalog = session.agent.toolCatalog?.some(
      (candidate) =>
        candidate.name === toolCall.name &&
        authorizeTool(candidate, identity).authorized,
    );
    return {
      kind: "immediate_error",
      toolCall,
      actionIndex,
      // Not loaded / not yet discovered is recoverable within the run: after
      // `search_tools` activates the tool, the same call must execute.
      cacheable: false,
      content: inCatalog
        ? {
            error:
              `Tool "${toolCall.name}" exists but is not loaded. ` +
              `Call search_tools with query "${toolCall.name}" to load it, then call it again.`,
          }
        : {
            error:
              `Unknown tool "${toolCall.name}". ` +
              "Use search_tools to find the right tool before calling it.",
          },
    };
  }

  const auth = authorizeTool(tool, identity);
  if (!auth.authorized) {
    const reason = auth.reason ?? "Tool not authorized";
    session.emit({
      type: "tool.denied",
      runId,
      turn: state.turn,
      callId: toolCall.callId,
      toolName: toolCall.name,
      reason,
      ...(toolLatencyMs(session, toolCall.callId) !== undefined
        ? { latencyMs: toolLatencyMs(session, toolCall.callId) }
        : {}),
      ...toolProvenanceFor(tool),
    });
    if (agent.unauthorizedToolMode === "fail-run") {
      throw new PolicyViolationError(reason, {
        toolName: toolCall.name,
        missingGrants: auth.missingGrants,
      });
    }
    return {
      kind: "immediate_error",
      toolCall,
      actionIndex,
      cacheable: true,
      content: { error: "Unauthorized", reason },
    };
  }

  const validation = validateJsonSchema(toolCall.arguments, tool.inputSchema);
  if (!validation.valid) {
    return {
      kind: "immediate_error",
      toolCall,
      actionIndex,
      cacheable: true,
      content: {
        error: "Invalid tool arguments",
        issues: validation.issues.map((issue) => ({ path: issue.path, message: issue.message })),
      },
    };
  }

  const evaluation = evaluateApproval({
    tool,
    args: toolCall.arguments,
    identity,
    ...(agent.approvalPolicy ? { policy: agent.approvalPolicy } : {}),
  });
  if (evaluation.action === "deny") {
    session.emit({
      type: "tool.denied",
      runId,
      turn: state.turn,
      callId: toolCall.callId,
      toolName: toolCall.name,
      reason: evaluation.reason,
      ...(toolLatencyMs(session, toolCall.callId) !== undefined
        ? { latencyMs: toolLatencyMs(session, toolCall.callId) }
        : {}),
      ...toolProvenanceFor(tool),
    });
    return {
      kind: "immediate_error",
      toolCall,
      actionIndex,
      cacheable: true,
      content: {
        error: "Tool denied by approval policy",
        reason: evaluation.reason,
        risk: evaluation.risk,
        ...(evaluation.matchedRuleId ? { matchedRuleId: evaluation.matchedRuleId } : {}),
      },
    };
  }

  return {
    kind: "ready",
    toolCall,
    actionIndex,
    tool,
    requiresApproval: !alreadyApproved && evaluation.action === "ask",
    evaluation,
  };
}

async function findStickyDecision(
  session: RunSession,
  request: ToolApprovalRequest,
): Promise<ToolApprovalDecision | undefined> {
  for (const scope of request.scopes) {
    const cached = session.approvalDecisions.get(approvalScopeKey(request, scope));
    if (cached) return cached;
  }
  return session.approvalStore?.findStickyDecision(request);
}

function approvalRecord(
  request: ToolApprovalRequest,
  decision: ApprovalDecision,
): ToolApprovalDecision {
  return {
    requestId: request.id,
    approved: decision.approved,
    scope: decision.scope ?? "once",
    decidedAtMs: decision.decidedAtMs ?? Date.now(),
    ...(decision.reason ? { reason: decision.reason } : {}),
    ...(decision.decidedBy ? { decidedBy: decision.decidedBy } : {}),
    ...(decision.editedArguments ? { editedArguments: decision.editedArguments } : {}),
    ...(decision.autoReviewed ? { autoReviewed: true } : {}),
    ...(request.matchedRuleId ? { matchedRuleId: request.matchedRuleId } : {}),
  };
}

async function rememberDecision(
  session: RunSession,
  request: ToolApprovalRequest,
  decision: ApprovalDecision,
): Promise<ToolApprovalDecision> {
  let effectiveRequest = request;
  if (decision.approved && decision.editedArguments) {
    const tool = session.toolMap.get(request.toolName);
    if (tool) {
      effectiveRequest = {
        ...request,
        arguments: structuredClone(decision.editedArguments),
        fingerprint: await approvalFingerprint(tool, decision.editedArguments),
      };
    }
  }
  const record = approvalRecord(effectiveRequest, decision);
  const scope = record.scope ?? "once";
  session.approvalDecisions.set(approvalScopeKey(effectiveRequest, scope), record);
  session.state.approvalDecisions = Object.fromEntries(session.approvalDecisions);
  session.emit({
    type: "approval.decided",
    runId: request.runId,
    turn: request.turn,
    requestId: request.id,
    approved: record.approved,
    ...(record.scope ? { scope: record.scope } : {}),
    ...(record.reason ? { reason: record.reason } : {}),
    ...(record.autoReviewed ? { autoReviewed: true } : {}),
    ...(record.decidedBy ? { decidedBy: record.decidedBy } : {}),
  });
  if (session.approvalStore) {
    await session.approvalStore.recordDecision(effectiveRequest, record);
  }
  return record;
}

function adapterDecision(record: ToolApprovalDecision): ApprovalDecision {
  return {
    approved: record.approved,
    ...(record.reason ? { reason: record.reason } : {}),
    ...(record.decidedBy ? { decidedBy: record.decidedBy } : {}),
    requestId: record.requestId,
    ...(record.scope ? { scope: record.scope } : {}),
    ...(record.editedArguments ? { editedArguments: record.editedArguments } : {}),
    ...(record.autoReviewed ? { autoReviewed: true } : {}),
    ...(record.matchedRuleId ? { matchedRuleId: record.matchedRuleId } : {}),
    ...(record.decidedAtMs !== undefined ? { decidedAtMs: record.decidedAtMs } : {}),
  };
}

type ApprovalEntry = Extract<PreflightEntry, { kind: "ready" }>;

async function buildApprovalRequest(
  session: RunSession,
  entry: ApprovalEntry,
): Promise<ToolApprovalRequest> {
  const { toolCall, tool, actionIndex, evaluation } = entry;
  const { runId, state } = session;
  const approvalOpId = buildApprovalOpId(runId, state.turn, actionIndex, toolCall.callId);
  const fingerprint = await approvalFingerprint(tool, toolCall.arguments);
  const createdAtMs = Date.now();
  const expiresAtMs = createdAtMs + 24 * 60 * 60 * 1000;
  return {
    id: approvalOpId,
    runId,
    agentId: session.agent.id,
    ...(state.threadId ? { sessionId: state.threadId } : {}),
    callId: toolCall.callId,
    toolName: toolCall.name,
    ...(tool.displayName ? { displayName: tool.displayName } : {}),
    source: tool.source ?? "custom",
    ...(tool.connectionId ? { connectionId: tool.connectionId } : {}),
    ...(tool.target ? { target: tool.target } : {}),
    risk: evaluation.risk,
    arguments: structuredClone(toolCall.arguments),
    fingerprint,
    reason: evaluation.reason,
    ...(evaluation.matchedRuleId ? { matchedRuleId: evaluation.matchedRuleId } : {}),
    policyMode: session.agent.approvalPolicy?.mode ?? "custom",
    scopes: evaluation.irreversible ? ["once"] : approvalScopesFor(tool),
    turn: state.turn,
    actionIndex,
    createdAtMs,
    expiresAtMs,
    approvalsRequired: session.agent.approvalPolicy?.escalation?.requireSecondApprover ? 2 : 1,
    ...(session.agent.approvalPolicy?.escalation
      ? { escalation: session.agent.approvalPolicy.escalation }
      : {}),
  };
}

function pendingFromRequest(
  request: ToolApprovalRequest,
  actionIndex: number,
): PendingApproval {
  return {
    opId: request.id,
    requestId: request.id,
    agentId: request.agentId,
    sessionId: request.sessionId,
    callId: request.callId,
    toolName: request.toolName,
    displayName: request.displayName,
    source: request.source,
    connectionId: request.connectionId,
    target: request.target,
    risk: request.risk,
    arguments: structuredClone(request.arguments),
    actionIndex,
    turn: request.turn,
    reason: request.reason,
    fingerprint: request.fingerprint,
    policyMode: request.policyMode,
    matchedRuleId: request.matchedRuleId,
    scopes: request.scopes,
    createdAtMs: request.createdAtMs,
    expiresAtMs: request.expiresAtMs,
    approvalsRequired: request.approvalsRequired,
    ...(request.escalation ? { escalation: request.escalation } : {}),
  };
}

function legacyApprovalRequest(
  pending: PendingApproval,
  identity: RunSession["identity"],
  runId: string,
): ApprovalRequest {
  return {
    opId: pending.opId,
    runId,
    turn: pending.turn,
    callId: pending.callId,
    toolName: pending.toolName,
    arguments: structuredClone(pending.arguments),
    identity,
    ...(pending.reason ? { reason: pending.reason } : {}),
  };
}

async function resolveWithoutUser(
  session: RunSession,
  request: ToolApprovalRequest,
  evaluation: ApprovalEvaluation,
): Promise<ApprovalDecision | undefined> {
  if (evaluation.irreversible) return undefined;

  const sticky = await findStickyDecision(session, request);
  if (sticky) return adapterDecision(sticky);

  if (evaluation.autoReview && session.approvalReviewer) {
    try {
      const review = await session.approvalReviewer.review(request);
      if (review.action === "allow") {
        const decision: ApprovalDecision = {
          approved: true,
          reason: review.reason,
          autoReviewed: true,
          requestId: request.id,
          decidedAtMs: Date.now(),
        };
        await rememberDecision(session, request, decision);
        return decision;
      }
    } catch {
      // Auto-review failure falls back to asking the user.
    }
  }
  return undefined;
}

async function awaitToolApprovals(
  session: RunSession,
  entries: readonly ApprovalEntry[],
): Promise<{
  decisions?: Map<number, ApprovalDecision>;
  suspended?: RunOutcome;
  steered?: boolean;
}> {
  const { runId, state, identity, executionAdapter } = session;
  const decisions = new Map<number, ApprovalDecision>();
  const internallyResolved: PendingApproval[] = [];
  const unresolved: Array<{
    entry: ApprovalEntry;
    request: ToolApprovalRequest;
    pending: PendingApproval;
  }> = [];

  for (const entry of entries) {
    const request = await buildApprovalRequest(session, entry);
    const resolved = await resolveWithoutUser(session, request, entry.evaluation);
    if (resolved) {
      decisions.set(entry.actionIndex, resolved);
      internallyResolved.push({
        ...pendingFromRequest(request, entry.actionIndex),
        resolved: true,
        decision: approvalRecord(request, resolved),
      });
      continue;
    }
    unresolved.push({
      entry,
      request,
      pending: pendingFromRequest(request, entry.actionIndex),
    });
  }

  if (unresolved.length === 0) return { decisions };

  const pendings = unresolved.map((item) => item.pending);
  state.pendingApprovals = [...internallyResolved, ...pendings].sort(
    (left, right) => left.actionIndex - right.actionIndex,
  );
  for (const pending of pendings) {
    session.emit({
      type: "approval.requested",
      runId,
      turn: state.turn,
      request: structuredClone(pending),
    });
  }
  session.emit({ type: "run.waiting", runId, pendingApprovals: structuredClone(pendings) });
  await setRunStatus(session, "Waiting");

  const { signal: stepSignal, cleanup } = createStepSignal(session);
  try {
    const steerRace = new Promise<never>((_, reject) => {
      if (stepSignal.aborted && stepSignal.reason instanceof SteerInterruptSignal) {
        reject(stepSignal.reason);
        return;
      }
      stepSignal.addEventListener(
        "abort",
        () => {
          if (stepSignal.reason instanceof SteerInterruptSignal) reject(stepSignal.reason);
        },
        { once: true },
      );
    });

    const waits = unresolved.map(({ pending }) =>
      executionAdapter.awaitApproval(
        {
          opId: pending.opId,
          runId,
          turn: pending.turn,
          kind: "approval",
          stateSnapshot: structuredClone(state),
        },
        legacyApprovalRequest(pending, identity, runId),
      ),
    );
    const settled = await Promise.race([Promise.allSettled(waits), steerRace]);
    assertNotAborted(session.signal);

    const stillPending: PendingApproval[] = [];
    const resolvedFromWait: PendingApproval[] = [];
    for (let index = 0; index < unresolved.length; index += 1) {
      const item = unresolved[index]!;
      const result = settled[index]!;
      if (result.status === "fulfilled") {
        const record = await rememberDecision(session, item.request, result.value);
        decisions.set(item.entry.actionIndex, result.value);
        resolvedFromWait.push({
          ...item.pending,
          resolved: true,
          decision: record,
        });
      } else if (result.reason instanceof ApprovalSuspensionSignal) {
        stillPending.push(item.pending);
      } else {
        throw result.reason;
      }
    }

    if (stillPending.length > 0) {
      state.pendingApprovals = [...internallyResolved, ...resolvedFromWait, ...stillPending].sort(
        (left, right) => left.actionIndex - right.actionIndex,
      );
      session.emit({
        type: "run.waiting",
        runId,
        pendingApprovals: structuredClone(stillPending),
      });
      return {
        decisions,
        suspended: {
          status: "Waiting",
          runId,
          pendingApprovals: structuredClone(stillPending),
          counters: structuredClone(state.counters),
          state: structuredClone(state),
        },
      };
    }

    state.pendingApprovals = undefined;
    return { decisions };
  } catch (err) {
    if (err instanceof SteerInterruptSignal || session.pendingSteers.length > 0) {
      state.pendingApprovals = undefined;
      return { steered: true };
    }
    throw err;
  } finally {
    cleanup();
  }
}

async function invokeToolStep(
  session: RunSession,
  entry: Extract<PreflightEntry, { kind: "ready" }>,
  stepSignal: AbortSignal,
): Promise<{
  actionIndex: number;
  toolCall: ToolCallRequest;
  result: JsonValue;
  isError: boolean;
  editedArguments?: JsonObject;
}> {
  const { runId, state, identity, executionAdapter } = session;
  const toolOpId = buildToolOpId(runId, state.turn, entry.actionIndex, entry.toolCall.callId);
  const span = startTelemetrySpan(session, "tool.execute", {
    runId,
    turn: state.turn,
    toolName: entry.toolCall.name,
    opId: toolOpId,
  });

  let result: JsonValue;
  let isError = false;
  const hookCtx = { runId, turn: state.turn, identity, state };

  try {
    if (session.agent.hooks?.beforeTool) {
      const decision = await session.agent.hooks.beforeTool(
        entry.toolCall,
        hookCtx,
      );
      if ("action" in decision && decision.action === "deny") {
        isError = true;
        result = { error: "Tool denied by hook", reason: decision.reason };
        span.end({ toolName: entry.toolCall.name, isError: true });
        return {
          actionIndex: entry.actionIndex,
          toolCall: entry.toolCall,
          result,
          isError,
          ...(entry.editedArguments ? { editedArguments: entry.editedArguments } : {}),
        };
      }
    }

    const timeoutMs = entry.tool.timeoutMs ?? 0;
    const timeoutController = new AbortController();
    const timer =
      timeoutMs > 0
        ? setTimeout(() => timeoutController.abort(new Error("Tool timed out")), timeoutMs)
        : undefined;
    const toolSignal =
      timeoutMs > 0
        ? AbortSignal.any([stepSignal, timeoutController.signal])
        : stepSignal;

    const retry = entry.tool.retry;
    const maxAttempts = Math.max(1, retry?.maxAttempts ?? 1);
    const baseDelay = Math.max(0, retry?.baseDelayMs ?? 250);
    const maxDelay = Math.max(baseDelay, retry?.maxDelayMs ?? 4_000);

    const runTool = async (): Promise<JsonValue> => {
      const deterministicKey =
        entry.tool.idempotencyKey ??
        (await approvalIdempotencyKey({
          runId,
          callId: entry.toolCall.callId,
          tool: entry.tool,
          args: entry.toolCall.arguments,
        }));
      let lastError: unknown;
      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        try {
          // Last signal before the real call: everything upstream (auth,
          // approval policy, approval wait, beforeTool hook) has cleared.
          assertNotAborted(session.signal);
          if (toolSignal.aborted) throw toolSignal.reason ?? new Error("Tool aborted");
          markToolStarted(session, entry.tool, entry.toolCall.callId, entry.toolCall.name, attempt);
          const execution = entry.tool.execute(structuredClone(entry.toolCall.arguments), {
            runId,
            ...(state.threadId !== undefined ? { threadId: state.threadId } : {}),
            turn: state.turn,
            callId: entry.toolCall.callId,
            identity,
            signal: toolSignal,
            idempotencyKey: deterministicKey,
            delegate: session.delegate,
            ...(session.deps !== undefined ? { deps: session.deps } : {}),
            ...(session.agent.metadata !== undefined ? { metadata: session.agent.metadata } : {}),
            onEvent: (event) => session.emit(event),
            requestHandoff: async (request) => {
              throw new HandoffSignal(request);
            },
            ...(session.askParent ? { askParent: session.askParent } : {}),
            registerTools: (tools) => session.registerTools(tools),
          });
          if (timeoutMs > 0) {
            let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
            const timeoutPromise = new Promise<never>((_, reject) => {
              timeoutHandle = setTimeout(
                () => reject(new Error(`Tool timed out after ${timeoutMs}ms`)),
                timeoutMs,
              );
            });
            try {
              return await Promise.race([execution, timeoutPromise]);
            } finally {
              if (timeoutHandle) clearTimeout(timeoutHandle);
            }
          }
          return await execution;
        } catch (err) {
          lastError = err;
          const timedOut =
            timeoutMs > 0 && err instanceof Error && /timed out after/.test(err.message);
          if (timedOut) {
            const provenance = toolProvenanceFor(entry.tool);
            const latencyMs = toolLatencyMs(session, entry.toolCall.callId);
            session.emit({
              type: "tool.timed_out",
              runId,
              turn: state.turn,
              callId: entry.toolCall.callId,
              toolName: entry.toolCall.name,
              timeoutMs,
              ...(latencyMs !== undefined ? { latencyMs } : {}),
              ...provenance,
            });
          }
          if (isFatalToolError(err) || err instanceof SteerInterruptSignal) throw err;
          if (attempt >= maxAttempts) throw err;
          const delay = Math.min(maxDelay, baseDelay * 2 ** (attempt - 1));
          const latencyMs = toolLatencyMs(session, entry.toolCall.callId);
          session.emit({
            type: "tool.retried",
            runId,
            turn: state.turn,
            callId: entry.toolCall.callId,
            toolName: entry.toolCall.name,
            attempt,
            delayMs: delay,
            reason: toErrorMessage(err),
            ...(latencyMs !== undefined ? { latencyMs } : {}),
            ...toolProvenanceFor(entry.tool),
          });
          if (delay > 0) {
            await new Promise<void>((resolve) => setTimeout(resolve, delay));
          }
        }
      }
      throw lastError instanceof Error ? lastError : new Error(String(lastError));
    };

    result = await executionAdapter.executeStep<JsonValue>(
      {
        opId: toolOpId,
        runId,
        turn: state.turn,
        kind: "tool",
        stateSnapshot: structuredClone(state),
      },
      runTool,
    );

    if (entry.tool.outputSchema) {
      const validation = validateJsonSchema(result, entry.tool.outputSchema);
      if (!validation.valid) {
        isError = true;
        result = {
          error: "Invalid tool output",
          issues: validation.issues.map((issue) => ({
            path: issue.path,
            message: issue.message,
          })),
        };
      }
    }

    if (!isError && session.agent.hooks?.afterTool) {
      result = await session.agent.hooks.afterTool(entry.toolCall, result, hookCtx);
    }

    if (timer) clearTimeout(timer);
    if (timeoutController.signal.aborted && !stepSignal.aborted) {
      const latencyMs = toolLatencyMs(session, entry.toolCall.callId);
      session.emit({
        type: "tool.timed_out",
        runId,
        turn: state.turn,
        callId: entry.toolCall.callId,
        toolName: entry.toolCall.name,
        timeoutMs,
        ...(latencyMs !== undefined ? { latencyMs } : {}),
        ...toolProvenanceFor(entry.tool),
      });
      isError = true;
      result = { error: `Tool timed out after ${timeoutMs}ms` };
    }
  } catch (err) {
    if (isFatalToolError(err) || err instanceof SteerInterruptSignal) {
      throw err;
    }
    if (stepSignal.aborted) {
      if (session.signal.aborted) assertNotAborted(session.signal);
      throw new SteerInterruptSignal();
    }
    isError = true;
    result =
      err instanceof ToolExecutionError && err.details
        ? { error: err.message, ...err.details }
        : { error: toErrorMessage(err) };
  } finally {
    span.end({ toolName: entry.toolCall.name, isError });
  }

  return {
    actionIndex: entry.actionIndex,
    toolCall: entry.toolCall,
    result,
    isError,
    ...(entry.editedArguments ? { editedArguments: entry.editedArguments } : {}),
  };
}

async function runReadySegment(
  session: RunSession,
  segment: Extract<PreflightEntry, { kind: "ready" }>[],
  allToolCalls: readonly ToolCallRequest[],
): Promise<{ interruptedBySteer: boolean }> {
  if (segment.length === 0) return { interruptedBySteer: false };

  const concurrency = Math.max(1, Math.floor(session.agent.limits?.maxConcurrentTools ?? 1));
  const anyUnsafe = segment.some((item) => item.tool.parallelSafe === false);

  // Sequential path handles concurrency=1 and any tool not marked parallelSafe.
  if (concurrency === 1 || anyUnsafe) {
    for (const item of segment) {
      assertNotAborted(session.signal);
      if (session.pendingSteers.length > 0) {
        await flushPendingSteers(session, allToolCalls);
        return { interruptedBySteer: true };
      }
      const maxToolCalls = session.agent.limits?.maxToolCalls;
      if (maxToolCalls !== undefined && session.state.counters.toolCalls >= maxToolCalls) {
        session.wrapUpReason = session.wrapUpReason ?? "tool_calls";
        session.emit({
          type: "run.limit_approaching",
          runId: session.runId,
          turn: session.state.turn,
          reason: "tool_calls",
          remaining: 0,
        });
        await recordToolResult(
          session,
          item.toolCall.callId,
          item.toolCall.name,
          { skipped: true, reason: "maxToolCalls reached" },
          true,
        );
        continue;
      }
      const { signal: stepSignal, cleanup } = createStepSignal(session);
      try {
        const outcome = await invokeToolStep(session, item, stepSignal);
        assertNotAborted(session.signal);
        session.state.counters.toolCalls += 1;
        session.toolCallCache.set(toolCallKey(outcome.toolCall), outcome.result);
        await recordToolResult(
          session,
          outcome.toolCall.callId,
          outcome.toolCall.name,
          outcome.editedArguments
            ? { result: outcome.result, editedArguments: outcome.editedArguments }
            : outcome.result,
          outcome.isError,
        );
      } catch (err) {
        if (err instanceof SteerInterruptSignal || session.pendingSteers.length > 0) {
          await flushPendingSteers(session, allToolCalls);
          return { interruptedBySteer: true };
        }
        throw err;
      } finally {
        cleanup();
      }
    }
    return { interruptedBySteer: false };
  }

  // Reserve budget slots upfront for the batch so parallel workers never exceed maxToolCalls.
  const maxTools = session.agent.limits?.maxToolCalls;
  let runnable = segment;
  if (maxTools !== undefined && session.state.counters.toolCalls + segment.length > maxTools) {
    const remaining = Math.max(0, maxTools - session.state.counters.toolCalls);
    runnable = segment.slice(0, remaining);
    session.wrapUpReason = session.wrapUpReason ?? "tool_calls";
    for (const skipped of segment.slice(remaining)) {
      await recordToolResult(
        session,
        skipped.toolCall.callId,
        skipped.toolCall.name,
        { skipped: true, reason: "maxToolCalls reached" },
        true,
      );
    }
  }

  const results: Array<Awaited<ReturnType<typeof invokeToolStep>> | undefined> = new Array(runnable.length);
  const { signal: stepSignal, cleanup } = createStepSignal(session);
  let nextSlot = 0;
  let fatalErr: unknown;
  let steered = false;

  const worker = async () => {
    while (true) {
      if (fatalErr !== undefined || steered || stepSignal.aborted) return;
      const slot = nextSlot;
      nextSlot += 1;
      if (slot >= runnable.length) return;
      try {
        results[slot] = await invokeToolStep(session, runnable[slot]!, stepSignal);
      } catch (err) {
        if (err instanceof SteerInterruptSignal) {
          steered = true;
        } else {
          fatalErr = err;
        }
        return;
      }
    }
  };

  try {
    const workerCount = Math.min(concurrency, runnable.length);
    await Promise.all(Array.from({ length: workerCount }, () => worker()));
  } finally {
    cleanup();
  }

  if (fatalErr !== undefined) throw fatalErr;
  assertNotAborted(session.signal);

  // Commit completed results strictly in ascending actionIndex order
  for (const res of results) {
    if (!res) continue;
    session.state.counters.toolCalls += 1;
    session.toolCallCache.set(toolCallKey(res.toolCall), res.result);
    await recordToolResult(
      session,
      res.toolCall.callId,
      res.toolCall.name,
      res.editedArguments
        ? { result: res.result, editedArguments: res.editedArguments }
        : res.result,
      res.isError,
    );
  }

  if (steered || session.pendingSteers.length > 0) {
    await flushPendingSteers(session, allToolCalls);
    return { interruptedBySteer: true };
  }
  return { interruptedBySteer: false };
}

export async function runActionBatch(
  session: RunSession,
  toolCalls: readonly ToolCallRequest[],
  startIndex: number,
  firstAlreadyApproved: boolean,
): Promise<RunOutcome | undefined> {
  const slice = toolCalls.slice(startIndex);
  const readySegment: Extract<PreflightEntry, { kind: "ready" }>[] = [];
  /** Entries preflighted while looking ahead for a multi-approval batch. */
  const preflightCache = new Map<number, PreflightEntry>();

  for (let offset = 0; offset < slice.length; offset += 1) {
    assertNotAborted(session.signal);
    if (session.pendingSteers.length > 0) {
      await runReadySegment(session, readySegment.splice(0), toolCalls);
      if (session.pendingSteers.length > 0) {
        await flushPendingSteers(session, toolCalls);
      }
      return undefined;
    }

    const actionIndex = startIndex + offset;
    const toolCall = slice[offset]!;
    const cacheKey = toolCallKey(toolCall);
    if (session.toolCallCache.has(cacheKey)) {
      session.repeatedToolCalls += 1;
      markToolRequested(session, toolCall.callId);
      session.emit({
        type: "tool.requested",
        runId: session.runId,
        turn: session.state.turn,
        callId: toolCall.callId,
        toolName: toolCall.name,
        arguments: toolCall.arguments,
        ...toolProvenanceFor(session.toolMap.get(toolCall.name)),
      });
      await recordToolResult(
        session,
        toolCall.callId,
        toolCall.name,
        {
          repeated: true,
          note: "This exact call already ran in this run. Use the previous result instead of calling it again.",
          result: session.toolCallCache.get(cacheKey) ?? null,
        },
        false,
      );
      if (session.repeatedToolCalls >= 2 && session.wrapUpReason === undefined) {
        session.wrapUpReason = "tool_calls";
        session.emit({
          type: "run.wrapup_started",
          runId: session.runId,
          turn: session.state.turn,
          reason: "tool_calls",
        });
      }
      continue;
    }
    const cachedEntry = preflightCache.get(actionIndex);
    if (cachedEntry) preflightCache.delete(actionIndex);
    const entry =
      cachedEntry ??
      preflightAction(
        session,
        toolCall,
        actionIndex,
        firstAlreadyApproved && offset === 0,
      );

    if (entry.kind === "immediate_error") {
      const segRes = await runReadySegment(session, readySegment.splice(0), toolCalls);
      if (segRes.interruptedBySteer) return undefined;
      if (entry.cacheable) session.toolCallCache.set(cacheKey, entry.content);
      await recordToolResult(session, entry.toolCall.callId, entry.toolCall.name, entry.content, true);
      continue;
    }

    if (entry.requiresApproval) {
      const segRes = await runReadySegment(session, readySegment.splice(0), toolCalls);
      if (segRes.interruptedBySteer) return undefined;

      const maxToolCalls = session.agent.limits?.maxToolCalls;
      if (maxToolCalls !== undefined && session.state.counters.toolCalls >= maxToolCalls) {
        session.wrapUpReason = session.wrapUpReason ?? "tool_calls";
        await recordToolResult(
          session,
          entry.toolCall.callId,
          entry.toolCall.name,
          { skipped: true, reason: "maxToolCalls reached" },
          true,
        );
        continue;
      }
      const approvalEntries: ApprovalEntry[] = [entry];
      let extraConsumed = 0;
      if (session.executionAdapter.supportsBatchApprovals) {
        for (let ahead = offset + 1; ahead < slice.length; ahead += 1) {
          if (session.pendingSteers.length > 0) break;
          const nextCall = slice[ahead]!;
          if (session.toolCallCache.has(toolCallKey(nextCall))) break;
          const nextIndex = startIndex + ahead;
          const nextEntry = preflightAction(session, nextCall, nextIndex, false);
          if (nextEntry.kind !== "ready" || !nextEntry.requiresApproval) {
            preflightCache.set(nextIndex, nextEntry);
            break;
          }
          approvalEntries.push(nextEntry);
          extraConsumed = ahead - offset;
        }
      }

      const approval = await awaitToolApprovals(session, approvalEntries);
      if (approval.steered) {
        await flushPendingSteers(session, toolCalls);
        return undefined;
      }
      if (approval.suspended) {
        return approval.suspended;
      }
      offset += extraConsumed;
      let denied = false;
      for (const approvalEntry of approvalEntries) {
        const decision = approval.decisions?.get(approvalEntry.actionIndex);
        if (!decision) {
          denied = true;
          continue;
        }
        if (!decision.approved) {
          const reason = decision.reason ?? "Tool execution denied by reviewer";
          recordApprovalDenial(
            session,
            approvalEntry.toolCall.callId,
            approvalEntry.toolCall.name,
            reason,
          );
          denied = true;
          continue;
        }

        let executable = approvalEntry;
        if (decision.editedArguments) {
          const editedCall: ToolCallRequest = {
            ...approvalEntry.toolCall,
            arguments: structuredClone(decision.editedArguments),
          };
          const validation = validateJsonSchema(
            editedCall.arguments,
            approvalEntry.tool.inputSchema,
          );
          if (!validation.valid) {
            const reason =
              "Edited arguments failed schema validation: " +
              validation.issues
                .map((issue) => `${issue.path} ${issue.message}`)
                .join("; ");
            recordApprovalDenial(
              session,
              approvalEntry.toolCall.callId,
              approvalEntry.toolCall.name,
              reason,
            );
            denied = true;
            continue;
          }
          const revalidated = preflightAction(
            session,
            editedCall,
            approvalEntry.actionIndex,
            true,
          );
          if (revalidated.kind !== "ready") {
            await recordToolResult(
              session,
              approvalEntry.toolCall.callId,
              approvalEntry.toolCall.name,
              revalidated.kind === "immediate_error"
                ? revalidated.content
                : { error: "Tool is no longer available" },
              true,
            );
            denied = true;
            continue;
          }
          executable = {
            ...revalidated,
            editedArguments: structuredClone(decision.editedArguments),
          };
        }

        if (session.state.status !== "ExecutingActions") {
          await setRunStatus(session, "ExecutingActions");
        }
        const singleRes = await runReadySegment(session, [executable], toolCalls);
        if (singleRes.interruptedBySteer) return undefined;
      }
      if (denied) {
        await setRunStatus(session, "BuildingContext");
        return undefined;
      }
      continue;
    }

    readySegment.push(entry);
  }

  const finalSeg = await runReadySegment(session, readySegment, toolCalls);
  if (finalSeg.interruptedBySteer) return undefined;

  if (session.state.status === "ExecutingActions") {
    await setRunStatus(session, "BuildingContext");
  }
  return undefined;
}

export async function resumePendingApproval(
  session: RunSession,
  approvalDecision?: ApprovalDecision | readonly ApprovalDecision[],
): Promise<RunOutcome | undefined> {
  const { runId, state, identity, executionAdapter } = session;
  const pendings = state.pendingApprovals;
  if (state.status !== "Waiting" || !pendings?.length) {
    throw new ValidationError(
      `Cannot resume run "${runId}" from status "${state.status}" without pendingApprovals`,
    );
  }

  const provided: readonly ApprovalDecision[] = approvalDecision
    ? Array.isArray(approvalDecision)
      ? approvalDecision
      : [approvalDecision as ApprovalDecision]
    : [];
  const byRequest = new Map<string, ApprovalDecision>();
  for (const decision of provided) {
    if (decision.requestId) byRequest.set(decision.requestId, decision);
  }

  const resolved: Array<{ pending: PendingApproval; decision: ApprovalDecision }> = [];
  const unresolved: PendingApproval[] = [];
  for (const pending of pendings) {
    const decision =
      (pending.resolved && pending.decision ? pending.decision : undefined) ??
      byRequest.get(pending.requestId ?? pending.opId) ??
      (provided.length === 1 && pendings.length === 1 ? provided[0] : undefined);
    if (decision) resolved.push({ pending, decision });
    else unresolved.push(pending);
  }

  // Fall back to the adapter for decisions the caller did not supply. This is
  // how replay tests and interactive local adapters resolve approvals.
  const stillUnresolved: PendingApproval[] = [];
  for (const pending of unresolved) {
    try {
      const decision = await executionAdapter.awaitApproval(
        {
          opId: pending.opId,
          runId,
          turn: pending.turn,
          kind: "approval",
          stateSnapshot: structuredClone(state),
        },
        legacyApprovalRequest(pending, identity, runId),
      );
      resolved.push({ pending, decision });
    } catch (err) {
      if (err instanceof ApprovalSuspensionSignal) {
        stillUnresolved.push(pending);
        continue;
      }
      if (err instanceof SteerInterruptSignal || session.pendingSteers.length > 0) {
        state.pendingApprovals = undefined;
        return undefined;
      }
      throw err;
    }
  }

  if (stillUnresolved.length > 0) {
    state.pendingApprovals = stillUnresolved;
    session.emit({
      type: "run.waiting",
      runId,
      pendingApprovals: structuredClone(stillUnresolved),
    });
    return {
      status: "Waiting",
      runId,
      pendingApprovals: structuredClone(stillUnresolved),
      counters: structuredClone(state.counters),
      state: structuredClone(state),
    };
  }

  state.pendingApprovals = undefined;
  resolved.sort((left, right) => left.pending.actionIndex - right.pending.actionIndex);

  const lastAssistant = [...state.messages]
    .reverse()
    .find((message) => message.role === "assistant" && message.toolCalls?.length);
  let batch: ToolCallRequest[] =
    lastAssistant?.role === "assistant" && lastAssistant.toolCalls
      ? [...lastAssistant.toolCalls]
      : resolved.map(({ pending }) => ({
          callId: pending.callId,
          name: pending.toolName,
          arguments: pending.arguments,
        }));

  let anyDenied = false;
  let maxIndex = -1;
  const executable: ApprovalEntry[] = [];

  for (const { pending, decision } of resolved) {
    maxIndex = Math.max(maxIndex, pending.actionIndex);
    const pendingTool = session.toolMap.get(pending.toolName);
    const edited = decision.editedArguments;
    let effectiveArguments = pending.arguments;
    let fingerprint = pending.fingerprint ?? "";

    if (edited && decision.approved) {
      if (!pendingTool) {
        recordApprovalDenial(
          session,
          pending.callId,
          pending.toolName,
          "Approved tool is no longer loaded",
        );
        anyDenied = true;
        continue;
      }
      const validation = validateJsonSchema(edited, pendingTool.inputSchema);
      if (!validation.valid) {
        const reason =
          "Edited arguments failed schema validation: " +
          validation.issues
            .map((issue) => `${issue.path} ${issue.message}`)
            .join("; ");
        recordApprovalDenial(session, pending.callId, pending.toolName, reason);
        anyDenied = true;
        continue;
      }
      effectiveArguments = structuredClone(edited);
      fingerprint = await approvalFingerprint(pendingTool, effectiveArguments);
    }

    const request: ToolApprovalRequest = {
      id: pending.requestId ?? pending.opId,
      runId,
      ...(pending.agentId ? { agentId: pending.agentId } : {}),
      ...(pending.sessionId ? { sessionId: pending.sessionId } : {}),
      callId: pending.callId,
      toolName: pending.toolName,
      ...(pending.displayName ? { displayName: pending.displayName } : {}),
      source: pending.source ?? "custom",
      ...(pending.connectionId ? { connectionId: pending.connectionId } : {}),
      ...(pending.target ? { target: pending.target } : {}),
      risk: pending.risk ?? "write",
      arguments: structuredClone(effectiveArguments),
      fingerprint,
      reason: pending.reason ?? "Tool requires approval.",
      ...(pending.matchedRuleId ? { matchedRuleId: pending.matchedRuleId } : {}),
      policyMode: pending.policyMode ?? "custom",
      scopes: pending.scopes ?? ["once"],
      turn: pending.turn,
      actionIndex: pending.actionIndex,
      createdAtMs: pending.createdAtMs ?? Date.now(),
      ...(pending.expiresAtMs ? { expiresAtMs: pending.expiresAtMs } : {}),
      ...(pending.approvalsRequired !== undefined
        ? { approvalsRequired: pending.approvalsRequired }
        : {}),
      ...(pending.escalation ? { escalation: pending.escalation } : {}),
    };
    await rememberDecision(session, request, decision);

    if (!decision.approved) {
      const reason = decision.reason ?? "Tool execution denied by reviewer";
      recordApprovalDenial(session, pending.callId, pending.toolName, reason);
      anyDenied = true;
      continue;
    }
    if (!pendingTool) {
      recordApprovalDenial(
        session,
        pending.callId,
        pending.toolName,
        "Approved tool is no longer loaded",
      );
      anyDenied = true;
      continue;
    }

    const existing = batch.find((call) => call.callId === pending.callId);
    const call: ToolCallRequest = {
      callId: pending.callId,
      name: pending.toolName,
      arguments: structuredClone(effectiveArguments),
    };
    batch = existing
      ? batch.map((candidate) => (candidate.callId === pending.callId ? call : candidate))
      : [...batch, call];

    const entry = preflightAction(session, call, pending.actionIndex, true);
    if (entry.kind !== "ready") {
      await recordToolResult(
        session,
        pending.callId,
        pending.toolName,
        entry.kind === "immediate_error"
          ? entry.content
          : { error: "Tool is no longer available" },
        true,
      );
      anyDenied = true;
      continue;
    }
    executable.push(
      edited && decision.approved
        ? { ...entry, editedArguments: structuredClone(effectiveArguments) }
        : entry,
    );
  }

  if (executable.length > 0) {
    if (session.state.status !== "ExecutingActions") {
      await setRunStatus(session, "ExecutingActions");
    }
    for (const entry of executable) {
      const result = await runReadySegment(session, [entry], batch);
      if (result.interruptedBySteer) return undefined;
    }
  }

  if (anyDenied) {
    await setRunStatus(session, "BuildingContext");
    return undefined;
  }

  return runActionBatch(session, batch, maxIndex + 1, false);
}
