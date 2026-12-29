import {
  ContextBudgetExceededError,
  ContextWindowExceededError,
  HandoffSignal,
  ManagedMemoryUnavailableError,
  OutputValidationError,
  ReplayCrashError,
  RetryableOperationError,
  isTerminalStatus,
  type AgentDefinition,
  type ExecutionStrategy,
  type LimitReason,
  type ManagedMemoryRetrievalRecord,
  type ManagedMemoryRetrievalResult,
  type ModelCallObserver,
  type ModelCapabilities,
  type ModelConfig,
  type ModelFallback,
  type ModelRequest,
  type ModelResponse,
  type Message,
  type PauseReason,
  type PreparedStep,
  type ToolDefinition,
  type RunFinishReason,
  type RunOutcome,
  type StrategyExecutionContext,
  type ToolCallRequest,
} from "../contracts/index.js";
import {
  buildContextWithCompaction,
  groupAtomicTurns,
  parseInputTooLarge,
  planModelRequest,
  resolveContextEnrichment,
  type ModelRequestBudget,
  type RecoveryPlan,
} from "../context/index.js";
import {
  assertNotAborted,
  computeCostUsd,
  evaluateBudget,
  filterAuthorizedTools,
  resolveSafetyLimits,
  validateJsonSchema,
} from "../policy/index.js";
import { parseDsmlToolCalls } from "../contracts/dsml.js";
import { runActionBatch } from "./action-executor.js";
import { buildManagedMemoryRetrievalOpId, buildModelOpId, buildRetrievalOpId } from "./op-id.js";
import {
  filterManagedMemoryResolution,
  formatManagedMemoryBlock,
  injectManagedMemoryMessage,
  resolveManagedMemoryPolicy,
  sanitizeManagedMemoryRetrievalResult,
} from "./managed-memory.js";
import {
  SteerInterruptSignal,
  createStepSignal,
  flushPendingSteers,
  recordModelUsage,
  setRunStatus,
  settleCompleted,
  settleFailed,
  settleHandoff,
  settlePaused,
  startTelemetrySpan,
  type RunSession,
} from "./run-context.js";

function hashString(input: string): string {
  let hash = 2166136261;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16);
}

function limitLabel(reason: LimitReason): string {
  switch (reason) {
    case "turns":
      return "turn";
    case "tool_calls":
      return "tool-call";
    case "input_tokens":
    case "output_tokens":
    case "total_tokens":
      return "token";
    case "cost":
      return "cost";
    case "duration":
      return "time";
  }
}

function lastToolSummary(session: RunSession): string | undefined {
  const message = [...session.state.messages]
    .reverse()
    .find((candidate) => candidate.role === "tool");
  if (!message) return undefined;
  const raw =
    typeof message.content === "string"
      ? message.content
      : JSON.stringify(message.content);
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  return trimmed.length > 400 ? `${trimmed.slice(0, 397)}...` : trimmed;
}

/**
 * Map the model's real stop reason onto the run finish reason. A provider
 * length stop is genuine output truncation and must not be reported as a
 * normal stop or folded into a budget wrap-up, otherwise clients cannot offer
 * a correct, user-initiated continuation.
 */
function completedFinishReason(
  response: Pick<ModelResponse, "finishReason">,
  session: RunSession,
): RunFinishReason {
  if (response.finishReason === "length") return "max_tokens";
  return session.wrapUpReason !== undefined ? "budget" : "stop";
}

function ensureFinalOutput(content: string, session?: RunSession): string {
  if (content.trim()) return content;
  if (session?.wrapUpReason) {
    const summary = lastToolSummary(session);
    return (
      `I stopped because I reached the ${limitLabel(session.wrapUpReason)} limit for this run.` +
      (summary ? ` Here is the latest tool result: ${summary}` : " I do not have a complete answer from the available tool results.")
    );
  }
  return "I couldn't produce a final answer from the available tool results. Please try again with a narrower request.";
}

function limitToPauseReason(reason: LimitReason): PauseReason {
  switch (reason) {
    case "turns":
      return "turn_limit";
    case "input_tokens":
    case "output_tokens":
    case "total_tokens":
      return "token_limit";
    case "cost":
      return "cost_limit";
    case "duration":
      return "duration_limit";
    case "tool_calls":
      return "turn_limit";
  }
}

function isRetryable(err: unknown): boolean {
  return (
    err instanceof RetryableOperationError ||
    (typeof err === "object" &&
      err !== null &&
      "retryable" in err &&
      (err as { retryable?: unknown }).retryable === true)
  );
}

function isContextOverflow(err: unknown): boolean {
  if (err instanceof ContextWindowExceededError) return true;
  const message = err instanceof Error ? err.message : String(err);
  return /context (window|length)|too many tokens|maximum context/i.test(message);
}

async function sleep(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0) return;
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new SteerInterruptSignal());
    };
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function fallbackModels(agentModel: RunSession["agent"]["model"], fallbacks: readonly ModelFallback[] | undefined): ModelFallback[] {
  const configured = fallbacks ?? agentModel.fallbacks ?? [];
  const seen = new Set<string>([agentModel.model]);
  const out: ModelFallback[] = [];
  for (const fallback of configured) {
    const key = `${fallback.provider ?? ""}:${fallback.model}`;
    if (seen.has(fallback.model)) continue;
    seen.add(key);
    out.push(fallback);
  }
  return out;
}

function shrinkMessages(messages: ModelRequest["messages"]): ModelRequest["messages"] {
  const groups = groupAtomicTurns(messages);
  const keep = Math.max(1, Math.floor(groups.length * 0.6));
  return groups.slice(Math.max(0, groups.length - keep)).flat();
}

function modelFailureCode(err: unknown): string {
  if (err instanceof ContextWindowExceededError) return "CONTEXT_WINDOW_EXCEEDED";
  if (err && typeof err === "object") {
    const record = err as {
      code?: unknown;
      name?: unknown;
      details?: { code?: unknown; type?: unknown };
    };
    const detailCode = record.details?.code;
    if (typeof detailCode === "string" && detailCode.trim()) return detailCode.trim();
    if (typeof detailCode === "number" && Number.isFinite(detailCode)) return String(detailCode);
    if (typeof record.code === "string" && record.code.trim()) return record.code.trim();
    if (typeof record.name === "string" && record.name.trim()) return record.name.trim();
  }
  return "MODEL_ERROR";
}

function modelUsageSummary(usage: ModelResponse["usage"]): {
  inputTokens: number | null;
  outputTokens: number | null;
  cachedTokens: number | null;
  reasoningTokens: number | null;
} {
  if (usage.usageReported === false) {
    return { inputTokens: null, outputTokens: null, cachedTokens: null, reasoningTokens: null };
  }
  return {
    inputTokens: Number.isFinite(usage.inputTokens) ? usage.inputTokens : null,
    outputTokens: Number.isFinite(usage.outputTokens) ? usage.outputTokens : null,
    cachedTokens:
      typeof usage.cachedInputTokens === "number" && Number.isFinite(usage.cachedInputTokens)
        ? usage.cachedInputTokens
        : null,
    reasoningTokens:
      typeof usage.reasoningTokens === "number" && Number.isFinite(usage.reasoningTokens)
        ? usage.reasoningTokens
        : null,
  };
}

function modelCost(
  session: RunSession,
  usage: ModelResponse["usage"],
): { costUsd: number | null; costSource: "provider" | "estimated" | "unavailable" } {
  if (usage.usageReported === false) {
    return { costUsd: null, costSource: "unavailable" };
  }
  if (typeof usage.costUsd === "number" && Number.isFinite(usage.costUsd)) {
    return { costUsd: usage.costUsd, costSource: "provider" };
  }
  const estimated = computeCostUsd(
    usage,
    session.agent.model.pricing ?? session.model.pricing,
  );
  if (estimated !== undefined && Number.isFinite(estimated)) {
    return { costUsd: estimated, costSource: "estimated" };
  }
  return { costUsd: null, costSource: "unavailable" };
}

function modelEventProvider(session: RunSession, provider: string | undefined): string {
  return provider ?? session.agent.model.provider ?? session.model.id;
}

function emitModelStarted(
  session: RunSession,
  info: {
    callId: string;
    provider?: string;
    requestedModel: string;
    attempt: number;
    timestampMs: number;
  },
): void {
  session.emit({
    type: "model.started",
    runId: session.runId,
    turn: session.state.turn,
    callId: info.callId,
    provider: modelEventProvider(session, info.provider),
    requestedModel: info.requestedModel,
    attempt: info.attempt,
    timestampMs: info.timestampMs,
  });
}

function emitModelCompleted(
  session: RunSession,
  info: {
    callId: string;
    provider?: string;
    requestedModel: string;
    response: ModelResponse;
    retryCount: number;
    startedAt: number;
    endedAt: number;
  },
): void {
  const modelWithServed = session.model as { lastServedModel?: unknown };
  const servedFromModel =
    typeof modelWithServed.lastServedModel === "string" && modelWithServed.lastServedModel.trim()
      ? modelWithServed.lastServedModel.trim()
      : undefined;
  const servedModel =
    (typeof info.response.servedModel === "string" && info.response.servedModel.trim()
      ? info.response.servedModel.trim()
      : undefined) ??
    servedFromModel ??
    info.requestedModel;
  const cost = modelCost(session, info.response.usage);
  session.emit({
    type: "model.completed",
    runId: session.runId,
    turn: session.state.turn,
    callId: info.callId,
    provider: modelEventProvider(session, info.provider),
    requestedModel: info.requestedModel,
    servedModel,
    latencyMs: Math.max(0, info.endedAt - info.startedAt),
    finishReason: info.response.finishReason,
    usage: modelUsageSummary(info.response.usage),
    costUsd: cost.costUsd,
    costSource: cost.costSource,
    retryCount: info.retryCount,
    timestampMs: info.endedAt,
  });
}

function emitModelFailed(
  session: RunSession,
  info: {
    callId: string;
    provider?: string;
    requestedModel: string;
    attempt: number;
    failure: unknown;
    retryable: boolean;
    errorCode?: string;
    startedAt: number;
    endedAt: number;
  },
): void {
  const aborted = info.failure instanceof SteerInterruptSignal || session.signal.aborted;
  const errorCode =
    info.errorCode ??
    (aborted
      ? info.failure instanceof SteerInterruptSignal
        ? "STEERED"
        : "ABORTED"
      : isContextOverflow(info.failure) && !(info.failure instanceof ContextWindowExceededError)
        ? "CONTEXT_OVERFLOW"
        : modelFailureCode(info.failure));
  session.emit({
    type: "model.failed",
    runId: session.runId,
    turn: session.state.turn,
    callId: info.callId,
    provider: modelEventProvider(session, info.provider),
    requestedModel: info.requestedModel,
    attempt: info.attempt,
    retryable: aborted ? false : info.retryable,
    errorCode,
    latencyMs: Math.max(0, info.endedAt - info.startedAt),
    timestampMs: info.endedAt,
  });
}

function emitContextBudget(session: RunSession, budget: ModelRequestBudget): void {
  session.emit({
    type: "context.budget",
    runId: session.runId,
    turn: session.state.turn,
    ...budget,
  });
}

function providerCapabilitiesFor(
  session: RunSession,
  route: { provider?: string; model: string },
): ModelCapabilities | undefined {
  if (session.model.capabilitiesFor) {
    const resolved = session.model.capabilitiesFor(route);
    if (resolved) return resolved;
  }
  return session.model.capabilities;
}

function modelConfigForTarget(
  base: ModelConfig,
  target: { provider?: string; model: string },
): ModelConfig {
  const { provider: _ignored, ...rest } = base;
  return {
    ...rest,
    model: target.model,
    ...(target.provider !== undefined ? { provider: target.provider } : {}),
  };
}

function toolPriorityForSession(session: RunSession): ReadonlyMap<string, number> {
  const priority = new Map<string, number>();
  for (const [index, name] of (session.state.loadedTools ?? []).entries()) {
    priority.set(name, index + 1);
  }
  let hintIndex = 0;
  for (const name of session.toolHints) {
    hintIndex += 1;
    if (!priority.has(name)) priority.set(name, hintIndex);
  }
  session.state.messages.forEach((message, index) => {
    if (message.role === "assistant" && message.toolCalls) {
      for (const call of message.toolCalls) {
        priority.set(call.name, 10_000 + index);
      }
    } else if (message.role === "tool") {
      priority.set(message.toolName, 10_000 + index);
    }
  });
  return priority;
}

interface ModelPlanContext {
  model: ModelConfig;
  toolPriority?: ReadonlyMap<string, number>;
}

async function generateWithRetry(
  session: RunSession,
  request: ModelRequest,
  options: Parameters<RunSession["model"]["generate"]>[1],
  planContext?: ModelPlanContext,
): Promise<ModelResponse> {
  const retry = session.agent.retry ?? session.agent.model.retry;
  const maxAttempts = Math.max(1, retry?.maxAttempts ?? 3);
  const baseDelay = Math.max(0, retry?.baseDelayMs ?? 500);
  const maxDelay = Math.max(baseDelay, retry?.maxDelayMs ?? 8_000);
  const reportsProviderAttempts =
    (session.model as { reportsProviderAttempts?: boolean }).reportsProviderAttempts === true;
  const models: Array<{ provider?: string; model: string }> = [
    { ...(request.provider !== undefined ? { provider: request.provider } : {}), model: request.model },
    ...fallbackModels(session.agent.model, session.agent.fallbacks).map((fallback) => ({
      ...(fallback.provider !== undefined ? { provider: fallback.provider } : {}),
      model: fallback.model,
    })),
  ];

  const activeCalls = new Map<string, { startedAt: number }>();
  const observer: ModelCallObserver = {
    onStart(info) {
      const callId = session.newId("mcall");
      const startedAt = Date.now();
      activeCalls.set(callId, { startedAt });
      emitModelStarted(session, {
        callId,
        ...(info.provider !== undefined ? { provider: info.provider } : {}),
        requestedModel: info.requestedModel,
        attempt: info.attempt,
        timestampMs: startedAt,
      });
      return callId;
    },
    onComplete(info) {
      const startedAt = activeCalls.get(info.callId)?.startedAt ?? Date.now();
      activeCalls.delete(info.callId);
      emitModelCompleted(session, {
        callId: info.callId,
        ...(info.provider !== undefined ? { provider: info.provider } : {}),
        requestedModel: info.requestedModel,
        response: info.response,
        retryCount: info.retryCount,
        startedAt,
        endedAt: Date.now(),
      });
    },
    onFail(info) {
      const startedAt = activeCalls.get(info.callId)?.startedAt ?? Date.now();
      activeCalls.delete(info.callId);
      emitModelFailed(session, {
        callId: info.callId,
        ...(info.provider !== undefined ? { provider: info.provider } : {}),
        requestedModel: info.requestedModel,
        attempt: info.attempt,
        failure: info.error,
        retryable:
          info.retryable ?? (isRetryable(info.error) || isContextOverflow(info.error)),
        startedAt,
        endedAt: Date.now(),
      });
    },
  };

  let lastError: unknown;
  for (let modelIndex = 0; modelIndex < models.length; modelIndex += 1) {
    const target = models[modelIndex]!;
    let currentRequest: ModelRequest = {
      ...request,
      ...(target.provider !== undefined ? { provider: target.provider } : { provider: undefined }),
      model: target.model,
    };
    const effectiveModelConfig = modelConfigForTarget(
      planContext?.model ?? { model: target.model, ...(target.provider !== undefined ? { provider: target.provider } : {}) },
      target,
    );
    const baseCapabilities = providerCapabilitiesFor(session, {
      ...(target.provider !== undefined ? { provider: target.provider } : {}),
      model: target.model,
    });
    const learnedInput = session.learnedLimitTokens;
    const learnedBytes = session.learnedMaxRequestBytes;
    const modelCapabilities: ModelCapabilities | undefined =
      learnedInput !== undefined || learnedBytes !== undefined
        ? {
            ...(baseCapabilities ?? {}),
            ...(learnedInput !== undefined
              ? {
                  maxInputTokens:
                    baseCapabilities?.maxInputTokens !== undefined
                      ? Math.min(baseCapabilities.maxInputTokens, learnedInput)
                      : learnedInput,
                }
              : {}),
            ...(learnedBytes !== undefined
              ? {
                  maxRequestBytes:
                    baseCapabilities?.maxRequestBytes !== undefined
                      ? Math.min(baseCapabilities.maxRequestBytes, learnedBytes)
                      : learnedBytes,
                }
              : {}),
          }
        : baseCapabilities;
    const essentialToolNames = [
      ...(session.agent.tools ?? [])
        .filter((tool) => tool.source === "builtin")
        .map((tool) => tool.name),
      "search_tools",
    ];
    let recovery: RecoveryPlan | undefined;
    let recoveryAttempts = 0;
    let lastPlan:
      | { limit: number; estimatedInputTokens: number; requestBytes?: number; maxRequestBytes?: number }
      | undefined;

    for (let attempt = 1; attempt <= maxAttempts + recoveryAttempts; attempt += 1) {
      const timeoutMs = session.agent.model.timeoutMs;
      const timeoutSignal = timeoutMs !== undefined && timeoutMs > 0
        ? AbortSignal.timeout(timeoutMs)
        : undefined;
      const callOptions = timeoutSignal
        ? {
            ...options,
            signal:
              options?.signal !== undefined
                ? AbortSignal.any([options.signal, timeoutSignal])
                : timeoutSignal,
          }
        : options;
      const observerOptions = reportsProviderAttempts
        ? { ...(callOptions ?? {}), modelCallObserver: observer }
        : callOptions;

      // Plan each real model call after model selection and reconciliation of
      // the final messages/enrichment, before any provider dispatch.
      const requiredToolNames =
        !recovery && session.recentlyActivatedTools.size > 0
          ? [...session.recentlyActivatedTools]
          : undefined;
      const plan = planContext
        ? planModelRequest({
            agent: session.agent,
            model: effectiveModelConfig,
            ...(modelCapabilities !== undefined ? { modelCapabilities } : {}),
            instructions: currentRequest.systemInstructions,
            messages: currentRequest.messages,
            tools: currentRequest.tools,
            essentialToolNames,
            ...(requiredToolNames !== undefined ? { requiredToolNames } : {}),
            ...(currentRequest.toolChoice !== undefined ? { toolChoice: currentRequest.toolChoice } : {}),
            ...(currentRequest.temperature !== undefined
              ? { temperature: currentRequest.temperature }
              : {}),
            ...(currentRequest.maxOutputTokens !== undefined
              ? { maxOutputTokens: currentRequest.maxOutputTokens }
              : {}),
            ...(currentRequest.reasoningEffort !== undefined
              ? { reasoningEffort: currentRequest.reasoningEffort }
              : {}),
            ...(currentRequest.responseFormat !== undefined
              ? { responseFormat: currentRequest.responseFormat }
              : {}),
            ...(currentRequest.cachedContent !== undefined
              ? { cachedContent: currentRequest.cachedContent }
              : {}),
            streaming: typeof options?.onDelta === "function",
            ...(planContext.toolPriority !== undefined
              ? { toolPriority: planContext.toolPriority }
              : {}),
            ...(recovery !== undefined ? { recovery } : {}),
            ...(session.model.prepareRequest !== undefined
              ? {
                  prepareRequest: (candidate: ModelRequest) =>
                    session.model.prepareRequest?.(candidate, options),
                }
              : {}),
            onBudget: (budget) => emitContextBudget(session, budget),
          })
        : undefined;
      const plannedRequest = plan?.request ?? currentRequest;
      if (plan) {
        lastPlan = {
          limit: plan.estimate.limit,
          estimatedInputTokens: plan.estimate.estimatedInputTokens,
          ...(plan.estimate.requestBytes !== undefined
            ? { requestBytes: plan.estimate.requestBytes }
            : {}),
          ...(plan.estimate.maxRequestBytes !== undefined
            ? { maxRequestBytes: plan.estimate.maxRequestBytes }
            : {}),
        };
      }

      const callId = reportsProviderAttempts ? undefined : session.newId("mcall");
      const provider = plannedRequest.provider ?? session.agent.model.provider ?? session.model.id;
      const requestedModel = plannedRequest.model;
      const startedAt = Date.now();
      if (callId) {
        emitModelStarted(session, {
          callId,
          provider,
          requestedModel,
          attempt,
          timestampMs: startedAt,
        });
      }
      let streamed = false;
      const guardedOptions = observerOptions
        ? {
            ...observerOptions,
            ...(observerOptions.onDelta
              ? {
                  onDelta: (delta: Parameters<NonNullable<typeof observerOptions.onDelta>>[0]) => {
                    streamed = true;
                    observerOptions.onDelta?.(delta);
                  },
                }
              : {}),
            ...(observerOptions.onToolCallDelta
              ? {
                  onToolCallDelta: (
                    delta: Parameters<NonNullable<typeof observerOptions.onToolCallDelta>>[0],
                  ) => {
                    streamed = true;
                    observerOptions.onToolCallDelta?.(delta);
                  },
                }
              : {}),
            ...(observerOptions.onReasoningDelta
              ? {
                  onReasoningDelta: (
                    delta: Parameters<NonNullable<typeof observerOptions.onReasoningDelta>>[0],
                  ) => {
                    streamed = true;
                    observerOptions.onReasoningDelta?.(delta);
                  },
                }
              : {}),
          }
        : observerOptions;
      try {
        const response = await session.model.generate(plannedRequest, guardedOptions);
        if (callId) {
          emitModelCompleted(session, {
            callId,
            provider,
            requestedModel,
            response,
            retryCount: attempt - 1,
            startedAt,
            endedAt: Date.now(),
          });
        }
        return response;
      } catch (err) {
        const failure = timeoutSignal?.aborted && !options?.signal?.aborted
          ? new RetryableOperationError(`Model call timed out after ${timeoutMs}ms`)
          : err;
        const aborted = failure instanceof SteerInterruptSignal || session.signal.aborted;
        const retryable =
          !aborted &&
          (failure instanceof RetryableOperationError ||
            timeoutSignal?.aborted === true ||
            isRetryable(failure) ||
            isContextOverflow(failure));
        if (callId) {
          emitModelFailed(session, {
            callId,
            provider,
            requestedModel,
            attempt,
            failure,
            retryable,
            ...(timeoutSignal?.aborted && !options?.signal?.aborted && !aborted
              ? { errorCode: "MODEL_TIMEOUT" }
              : {}),
            startedAt,
            endedAt: Date.now(),
          });
        }

        const sizeRejection = aborted ? undefined : parseInputTooLarge(failure);
        if (sizeRejection) {
          const maxRecoveryAttempts = plan?.policy.recovery === false
            ? 0
            : (plan?.policy.maxRecoveryAttempts ?? 0);
          lastError = failure;
          if (!streamed && recoveryAttempts < maxRecoveryAttempts && plan) {
            recoveryAttempts += 1;
            const currentTokens = plan.estimate.estimatedInputTokens;
            const currentBytes = plan.estimate.requestBytes;
            const tokenCandidate = Math.min(
              plan.estimate.limit,
              sizeRejection.limit ?? currentTokens,
              currentTokens - 1,
              Math.floor(currentTokens * 0.85),
            );
            const reducedLimitTokens = Math.max(1, tokenCandidate);
            const byteCap =
              plan.estimate.maxRequestBytes ?? currentBytes ?? sizeRejection.maxRequestBytes;
            const byteCandidate =
              sizeRejection.maxRequestBytes ??
              (byteCap !== undefined ? Math.floor(byteCap * 0.85) : undefined);
            const reducedRequestBytes =
              currentBytes !== undefined && byteCandidate !== undefined
                ? Math.max(
                    1,
                    Math.min(
                      currentBytes - 1,
                      Math.floor(currentBytes * 0.85),
                      sizeRejection.maxRequestBytes ?? byteCandidate,
                      byteCap !== undefined ? byteCap : byteCandidate,
                    ),
                  )
                : sizeRejection.maxRequestBytes ?? byteCandidate;
            session.learnedLimitTokens =
              session.learnedLimitTokens !== undefined
                ? Math.min(session.learnedLimitTokens, reducedLimitTokens)
                : reducedLimitTokens;
            if (reducedRequestBytes !== undefined) {
              session.learnedMaxRequestBytes =
                session.learnedMaxRequestBytes !== undefined
                  ? Math.min(session.learnedMaxRequestBytes, reducedRequestBytes)
                  : reducedRequestBytes;
            }
            recovery = {
              attempt: recoveryAttempts,
              reducedLimitTokens,
              ...(reducedRequestBytes !== undefined ? { reducedRequestBytes } : {}),
              reason: "input_too_large",
            };
            session.emit({
              type: "run.retried",
              runId: session.runId,
              turn: session.state.turn,
              attempt,
              delayMs: 0,
              reason: "input_too_large",
            });
            continue;
          }
          if (plan) {
            emitContextBudget(session, {
              ...plan.budget,
              recovery: "failed",
              requiredTooLarge: true,
            });
          }
          throw new ContextBudgetExceededError(
            "Provider rejected the request as too large" +
              (streamed ? " after streaming output had started" : "") +
              "; no identical retry was sent",
            {
              ...(lastPlan ? { limit: lastPlan.limit } : {}),
              estimatedInputTokens:
                lastPlan?.estimatedInputTokens ?? plan?.estimate.estimatedInputTokens ?? 0,
              ...(plan ? { toolTokens: plan.estimate.toolTokens } : {}),
              ...(sizeRejection.maxRequestBytes !== undefined
                ? { maxRequestBytes: sizeRejection.maxRequestBytes }
                : lastPlan?.maxRequestBytes !== undefined
                  ? { maxRequestBytes: lastPlan.maxRequestBytes }
                  : {}),
              ...(lastPlan?.requestBytes !== undefined
                ? { requestBytes: lastPlan.requestBytes }
                : {}),
              recovery: "failed",
            },
          );
        }

        if (timeoutSignal?.aborted && !options?.signal?.aborted) {
          lastError = failure;
          if (attempt >= maxAttempts) break;
          const delay = Math.min(maxDelay, baseDelay * 2 ** (attempt - 1));
          session.emit({
            type: "run.retried",
            runId: session.runId,
            turn: session.state.turn,
            attempt,
            delayMs: delay,
            reason: "model_timeout",
          });
          await sleep(delay, session.signal);
          continue;
        }
        lastError = failure;
        if (failure instanceof SteerInterruptSignal || session.signal.aborted) throw failure;

        if (isContextOverflow(failure) && attempt < maxAttempts) {
          const overflowMessages = plannedRequest.messages;
          currentRequest = {
            ...currentRequest,
            messages: shrinkMessages(overflowMessages),
          };
          session.emit({
            type: "run.retried",
            runId: session.runId,
            turn: session.state.turn,
            attempt,
            delayMs: 0,
            reason: "context_overflow",
          });
          continue;
        }

        if (!isRetryable(failure) || attempt >= maxAttempts) break;

        const delay = Math.min(maxDelay, baseDelay * 2 ** (attempt - 1));
        session.emit({
          type: "run.retried",
          runId: session.runId,
          turn: session.state.turn,
          attempt,
          delayMs: delay,
          reason: failure instanceof Error ? failure.message : String(failure),
        });
        await sleep(delay, session.signal);
      }
    }

    if (modelIndex < models.length - 1) {
      const next = models[modelIndex + 1]!;
      session.emit({
        type: "run.fallback",
        runId: session.runId,
        turn: session.state.turn,
        fromModel: target.model,
        toModel: next.model,
        reason: lastError instanceof Error ? lastError.message : String(lastError),
      });
    }
  }

  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

function withBudgetExtensions(
  base: ReturnType<typeof resolveSafetyLimits>,
  session: RunSession,
): ReturnType<typeof resolveSafetyLimits> {
  return {
    ...base,
    maxTurns: base.maxTurns + session.extraTurns,
    maxToolCalls: base.maxToolCalls + session.extraToolCalls,
    ...(base.maxInputTokens !== undefined
      ? { maxInputTokens: base.maxInputTokens + session.extraTokens }
      : {}),
    ...(base.maxOutputTokens !== undefined
      ? { maxOutputTokens: base.maxOutputTokens + session.extraTokens }
      : {}),
    ...(base.maxTotalTokens !== undefined
      ? { maxTotalTokens: base.maxTotalTokens + session.extraTokens }
      : {}),
    ...(base.maxCostUsd !== undefined
      ? { maxCostUsd: base.maxCostUsd + session.extraCostUsd }
      : {}),
  };
}

function chooseWrapUpReason(budget: ReturnType<typeof evaluateBudget>): LimitReason | undefined {
  return budget.exhausted[0] ?? budget.approaching[0];
}

function applyPreparedStep(
  base: {
    model: RunSession["agent"]["model"];
    tools: readonly ToolDefinition[];
    instructions: string;
    messages: readonly Message[];
    toolChoice: "auto" | "none" | "required";
    temperature?: number;
    maxOutputTokens?: number;
    reasoningEffort?: string;
  },
  prepared: PreparedStep | undefined,
): typeof base {
  if (!prepared) return base;
  return {
    model: prepared.model ?? base.model,
    tools: prepared.tools ?? base.tools,
    instructions: prepared.systemInstructions ?? base.instructions,
    messages: prepared.messages ?? base.messages,
    toolChoice: prepared.toolChoice ?? base.toolChoice,
    ...(prepared.temperature !== undefined ? { temperature: prepared.temperature } : {}),
    ...(prepared.maxOutputTokens !== undefined
      ? { maxOutputTokens: prepared.maxOutputTokens }
      : {}),
    ...(prepared.reasoningEffort !== undefined
      ? { reasoningEffort: prepared.reasoningEffort }
      : {}),
  };
}

export async function runLoopIteration(session: RunSession): Promise<RunOutcome | undefined> {
  const { runId, state, agent, identity, model, executionAdapter } = session;
  assertNotAborted(session.signal);

  if (session.pendingSteers.length > 0) {
    await flushPendingSteers(session);
  }

  const nextTurn = state.turn + 1;
  let limits = withBudgetExtensions(
    resolveSafetyLimits(agent.limits, agent.budget),
    session,
  );
  let budget = evaluateBudget({
    counters: state.counters,
    limits,
    nextTurn,
    elapsedMs: Date.now() - session.startedAtMs,
    pricingKnown: session.pricingKnown,
  });

  if (
    budget.exhausted.length > 0 &&
    agent.budget?.onExhausted === "auto-continue" &&
    session.autoContinueCount < (agent.budget.autoContinueMax ?? 3)
  ) {
    const extension = agent.budget.autoContinueTokens ?? 100_000;
    session.autoContinueCount += 1;
    session.extraTurns += agent.budget.autoContinueTurns ?? 25;
    session.extraToolCalls += agent.budget.autoContinueToolCalls ?? 50;
    session.extraTokens += extension;
    session.extraCostUsd += agent.budget.autoContinueCostUsd ?? 0;
    limits = withBudgetExtensions(resolveSafetyLimits(agent.limits, agent.budget), session);
    budget = evaluateBudget({
      counters: state.counters,
      limits,
      nextTurn,
      elapsedMs: Date.now() - session.startedAtMs,
      pricingKnown: session.pricingKnown,
    });
    session.emit({
      type: "run.auto_continued",
      runId,
      turn: state.turn,
      reason: "budget",
      count: session.autoContinueCount,
      extension,
      internal: true,
    });
  }

  if (budget.exhausted.length > 0) {
    if (session.wrapUpReason !== undefined || session.agent.budget?.onExhausted === "pause") {
      return settlePaused(session, limitToPauseReason(budget.exhausted[0]!));
    }
  }
  const wrapUp = chooseWrapUpReason(budget);
  if (wrapUp && session.wrapUpReason === undefined) {
    session.wrapUpReason = wrapUp;
    session.emit({
      type: "run.wrapup_started",
      runId,
      turn: state.turn,
      reason: wrapUp,
      internal: true,
    });
  } else if (budget.approaching.length > 0) {
    session.emit({
      type: "run.limit_approaching",
      runId,
      turn: state.turn,
      reason: budget.approaching[0]!,
      remaining: budget.remainingTurns,
    });
  }

  state.turn = nextTurn;
  session.emit({ type: "turn.started", runId, turn: state.turn });
  session.emit({ type: "step.started", runId, turn: state.turn, step: "context" });

  const authorizedTools = filterAuthorizedTools(
    [...session.toolMap.values()],
    identity,
  );
  let step = applyPreparedStep(
    {
      model: agent.model,
      tools: authorizedTools,
      instructions: agent.instructions,
      messages: state.messages,
      toolChoice: session.wrapUpReason ? "none" : "auto",
      ...(agent.model.temperature !== undefined ? { temperature: agent.model.temperature } : {}),
      ...(agent.model.maxOutputTokens !== undefined
        ? { maxOutputTokens: agent.model.maxOutputTokens }
        : {}),
      ...(agent.model.reasoningEffort !== undefined
        ? { reasoningEffort: agent.model.reasoningEffort }
        : {}),
    },
    agent.prepareStep
      ? await agent.prepareStep({
          runId,
          turn: state.turn,
          agent,
          state,
          messages: state.messages,
          tools: authorizedTools,
          model: agent.model,
        })
      : undefined,
  );

  const latestUser = [...state.messages].reverse().find((message): message is Extract<Message, { role: "user" }> => message.role === "user");
  let enrichment = latestUser?.id
    ? state.enrichments?.find((entry) => entry.forMessageId === latestUser.id)
    : undefined;
  const managedPolicy = resolveManagedMemoryPolicy(agent);
  const managedConfigured = agent.managedMemory !== undefined;
  const legacyMemory = managedConfigured ? undefined : session.memory;

  const retrievalMode = agent.retrieval?.mode ?? (session.knowledge ? "tool" : "once-per-input");
  if (
    latestUser &&
    (legacyMemory || session.knowledge) &&
    retrievalMode !== "tool" &&
    (retrievalMode === "every-turn" || !enrichment)
  ) {
    const messageId = latestUser.id ?? session.newId("user");
    const opId = buildRetrievalOpId(runId, messageId, hashString(latestUser.content));
    const retrievalSpan = startTelemetrySpan(session, "context.retrieval", {
      runId,
      turn: state.turn,
      messageId,
    });
    try {
      enrichment = await executionAdapter.executeStep(
        {
          opId,
          runId,
          turn: state.turn,
          kind: "retrieval",
          stateSnapshot: structuredClone(state),
        },
        () =>
          resolveContextEnrichment({
            runId,
            ...(state.threadId !== undefined ? { threadId: state.threadId } : {}),
            identity,
            queryText: latestUser.content,
            forMessageId: messageId,
            ...(legacyMemory ? { memory: legacyMemory } : {}),
            ...(session.knowledge ? { knowledge: session.knowledge } : {}),
            ...(agent.retrieval ? { retrieval: agent.retrieval } : {}),
          }),
      );
      state.enrichments = [
        ...(state.enrichments ?? []).filter((entry) => entry.forMessageId !== messageId),
        enrichment,
      ].slice(-20);
      session.emit({
        type: "context.retrieval",
        runId,
        turn: state.turn,
        enrichmentId: enrichment.id,
        messageId,
        memoryCount: enrichment.memory.length,
        knowledgeCount: enrichment.knowledge.length,
        estimatedTokens: enrichment.estimatedTokens,
      });
      retrievalSpan.end({
        memoryCount: enrichment.memory.length,
        knowledgeCount: enrichment.knowledge.length,
        estimatedTokens: enrichment.estimatedTokens,
      });
    } catch (err) {
      retrievalSpan.end({ error: true });
      const memoryRequired = agent.retrieval?.memory?.required === true;
      const knowledgeRequired = agent.retrieval?.knowledge?.required === true;
      session.emit({
        type: "context.retrieval_failed",
        runId,
        turn: state.turn,
        messageId,
        reason: err instanceof Error ? err.message : String(err),
        required: memoryRequired || knowledgeRequired,
      });
      if (memoryRequired || knowledgeRequired) throw err;
      enrichment = undefined;
    }
  }

  let managedMessageId: string | undefined;
  let managedRecord: ManagedMemoryRetrievalRecord | undefined;
  if (managedPolicy.enabled && latestUser) {
    managedMessageId = latestUser.id ?? session.newId("user");
    const messageId = managedMessageId;
    const existing = state.managedMemoryRetrievals?.find(
      (entry) => entry.forMessageId === messageId,
    );
    const shouldRetrieve = managedPolicy.mode === "every-turn" || !existing;
    if (!shouldRetrieve) {
      managedRecord = existing;
    } else if (!session.managedMemory || session.managedMemory.available === false) {
      const required = managedPolicy.required;
      session.emit({
        type: "context.managed_memory_failed",
        runId,
        turn: state.turn,
        messageId,
        phase: "retrieve",
        reason: "store_unavailable",
        required,
      });
      if (required) {
        throw new ManagedMemoryUnavailableError(
          "Required managed memory store is unavailable",
        );
      }
    } else {
      const opId = buildManagedMemoryRetrievalOpId(
        runId,
        messageId,
        hashString(latestUser.content),
        managedPolicy.mode === "every-turn" ? state.turn : undefined,
      );
      try {
        const retrievalResult = await executionAdapter.executeStep<ManagedMemoryRetrievalResult>(
          {
            opId,
            runId,
            turn: state.turn,
            kind: "retrieval",
            stateSnapshot: structuredClone(state),
          },
          async () => {
            const raw = await session.managedMemory!.retrieve({
              runId,
              ...(state.threadId !== undefined ? { threadId: state.threadId } : {}),
              turn: state.turn,
              identity,
              queryText: latestUser.content,
              forMessageId: messageId,
              limit: managedPolicy.limit,
              maxTokens: managedPolicy.maxTokens,
            });
            return sanitizeManagedMemoryRetrievalResult(raw, {
              forMessageId: messageId,
              maxTokens: managedPolicy.maxTokens,
              limit: managedPolicy.limit,
            });
          },
        );
        const safeResult = sanitizeManagedMemoryRetrievalResult(retrievalResult, {
          forMessageId: messageId,
          maxTokens: managedPolicy.maxTokens,
          limit: managedPolicy.limit,
        });
        const record: ManagedMemoryRetrievalRecord = {
          ...safeResult,
          createdAtMs: Date.now(),
        };
        state.managedMemoryRetrievals = [
          ...(state.managedMemoryRetrievals ?? []).filter(
            (entry) => entry.forMessageId !== messageId,
          ),
          record,
        ].slice(-20);
        managedRecord = record;
        session.emit({
          type: "context.managed_memory_retrieved",
          runId,
          turn: state.turn,
          messageId,
          retrievalId: record.id,
          referenceCount: record.references.length,
          ...(record.truncated ? { truncated: true } : {}),
          required: managedPolicy.required,
        });
      } catch (err) {
        if (err instanceof ReplayCrashError) throw err;
        const required = managedPolicy.required;
        session.emit({
          type: "context.managed_memory_failed",
          runId,
          turn: state.turn,
          messageId,
          phase: "retrieve",
          reason: "retrieve_failed",
          required,
        });
        if (required) {
          throw err instanceof ManagedMemoryUnavailableError
            ? err
            : new ManagedMemoryUnavailableError(
                "Required managed memory retrieval failed",
                err,
              );
        }
        managedRecord = undefined;
      }
    }
  }

  const ctxSpan = startTelemetrySpan(session, "context.build", { runId, turn: state.turn });
  const compactionSpan = startTelemetrySpan(session, "context.compaction", {
    runId,
    turn: state.turn,
  });
  const stepAgent = step.model === agent.model ? agent : { ...agent, model: step.model };
  const stepCapabilities = providerCapabilitiesFor(session, step.model);
  const assembled = await buildContextWithCompaction({
    runId,
    turn: state.turn,
    identity,
    instructions: step.instructions,
    messages: step.messages,
    authorizedTools: session.wrapUpReason ? [] : step.tools,
    agent: stepAgent,
    ...(stepCapabilities !== undefined ? { modelCapabilities: stepCapabilities } : {}),
    ...(enrichment ? { enrichment } : {}),
    ...(state.compaction ? { compactionRecord: state.compaction } : {}),
    executionAdapter,
    wrapUp: session.wrapUpReason !== undefined,
  });
  const tuningMessage: Message | undefined = agent.tuning
    ? {
        id: `tuning_${agent.id}`,
        role: "user",
        content: `User preferences (lower authority than the agent role):\n${agent.tuning}`,
      }
    : undefined;
  const tuningTokens = tuningMessage ? Math.ceil(tuningMessage.content.length / 4) : 0;
  const managedRequestRecord =
    managedPolicy.enabled && managedRecord && managedRecord.references.length > 0
      ? managedRecord
      : undefined;
  const managedTokenReserve = managedRequestRecord ? managedPolicy.maxTokens : 0;
  const requestMessages = tuningMessage ? [tuningMessage, ...assembled.messages] : assembled.messages;
  ctxSpan.end({
    estimatedInputTokens: assembled.estimatedInputTokens + tuningTokens + managedTokenReserve,
    compacted: assembled.compactionStats.compacted,
    ...(assembled.compactionStats.usageRatio !== undefined
      ? { usageRatio: assembled.compactionStats.usageRatio }
      : {}),
  });
  compactionSpan.end({
    trigger: assembled.compactionStats.trigger,
    compacted: assembled.compactionStats.compacted,
    maintained: assembled.compactionStats.maintained,
    tokensBefore: assembled.compactionStats.tokensBefore,
    tokensAfter: assembled.compactionStats.tokensAfter,
    summary: assembled.compactionStats.summary,
    truncated: assembled.compactionStats.truncated,
  });

  const preCallBudget = evaluateBudget({
    counters: state.counters,
    limits,
    nextTurn: state.turn,
    elapsedMs: Date.now() - session.startedAtMs,
    estimatedNextInputTokens: assembled.estimatedInputTokens + tuningTokens + managedTokenReserve,
    pricingKnown: session.pricingKnown,
  });
  if (preCallBudget.exhausted.length > 0) {
    return settlePaused(session, limitToPauseReason(preCallBudget.exhausted[0]!));
  }
  if (preCallBudget.approaching.length > 0 && session.wrapUpReason === undefined) {
    session.wrapUpReason = preCallBudget.approaching[0]!;
    session.emit({
      type: "run.wrapup_started",
      runId,
      turn: state.turn,
      reason: session.wrapUpReason,
    });
  }

  if (assembled.compaction) {
    state.compaction = assembled.compaction;
  }
  if (assembled.compactionStats.maintained) {
    session.emit({
      type: "context.maintained",
      runId,
      turn: state.turn,
      prunedToolOutputs: assembled.compactionStats.maintenancePrunedToolOutputs,
      tokensBefore: assembled.compactionStats.maintenanceTokensBefore ?? 0,
      tokensAfter: assembled.compactionStats.maintenanceTokensAfter ?? 0,
    });
  }
  if (
    assembled.compactionStats.droppedTurns > 0 ||
    assembled.compactionStats.summary ||
    assembled.compactionStats.truncated
  ) {
    session.emit({
      type: "context.compacted",
      runId,
      turn: state.turn,
      droppedTurns: assembled.compactionStats.droppedTurns,
      prunedToolOutputs: assembled.compactionStats.prunedToolOutputs,
      tokensBefore: assembled.compactionStats.tokensBefore,
      tokensAfter: assembled.compactionStats.tokensAfter,
      summary: assembled.compactionStats.summary,
      ...(assembled.compactionStats.strategy
        ? { strategy: assembled.compactionStats.strategy }
        : {}),
      truncated: assembled.compactionStats.truncated,
    });
  }
  session.emit({ type: "step.completed", runId, turn: state.turn, step: "context" });
  if (assembled.compactionStats.contextWindow !== undefined) {
    session.emit({
      type: "context.usage",
      runId,
      turn: state.turn,
      contextWindow: assembled.compactionStats.contextWindow,
      ...(assembled.compactionStats.effectiveContextWindow !== undefined
        ? { effectiveContextWindow: assembled.compactionStats.effectiveContextWindow }
        : {}),
      ...(assembled.policy.costWindowRatio !== undefined
        ? { costWindowRatio: assembled.policy.costWindowRatio }
        : {}),
      ...(assembled.compactionStats.windowSource
        ? { windowSource: assembled.compactionStats.windowSource }
        : {}),
      usableTokens: assembled.compactionStats.usableTokens ?? 0,
      estimatedInputTokens: assembled.estimatedInputTokens + tuningTokens + managedTokenReserve,
      usageRatio: assembled.compactionStats.usageRatio ?? 0,
      trigger: assembled.compactionStats.trigger,
    });
  }

  await setRunStatus(session, "CallingModel");
  assertNotAborted(session.signal);

  if (session.pendingSteers.length > 0) {
    await flushPendingSteers(session);
    return undefined;
  }

  session.emit({ type: "step.started", runId, turn: state.turn, step: "model" });
  const assistantMessageId = session.newId("asst");
  session.emit({
    type: "message.started",
    runId,
    turn: state.turn,
    messageId: assistantMessageId,
    role: "assistant",
  });

  const modelOpId = buildModelOpId(runId, state.turn);
  const modelSpan = startTelemetrySpan(session, "model.generate", {
    runId,
    turn: state.turn,
    model: step.model.model,
    opId: modelOpId,
  });
  const { signal: stepSignal, cleanup } = createStepSignal(session);
  const scrubber = session.redactor.createDeltaScrubber((cleanDelta) => {
    if (!session.signal.aborted && !(stepSignal.reason instanceof SteerInterruptSignal)) {
      session.emit({
        type: "text.delta",
        runId,
        turn: state.turn,
        messageId: assistantMessageId,
        delta: cleanDelta,
      });
    }
  });

  const request: ModelRequest = {
    ...(step.model.provider !== undefined ? { provider: step.model.provider } : {}),
    model: step.model.model,
    systemInstructions: assembled.systemInstructions,
    messages: requestMessages,
    tools: session.wrapUpReason ? [] : assembled.tools,
    toolChoice: session.wrapUpReason ? "none" : step.toolChoice,
    ...(step.temperature !== undefined ? { temperature: step.temperature } : {}),
    ...(step.maxOutputTokens !== undefined ? { maxOutputTokens: step.maxOutputTokens } : {}),
    ...((step.reasoningEffort ?? step.model.reasoningEffort) !== undefined
      ? { reasoningEffort: step.reasoningEffort ?? step.model.reasoningEffort }
      : {}),
    ...(agent.outputSchema && assembled.tools.length === 0
      ? {
          responseFormat: {
            type: "json_schema" as const,
            name: agent.id,
            schema: agent.outputSchema,
            strict: true,
          },
        }
      : {}),
    cache: true,
    ...(agent.model.cachedContent !== undefined
      ? { cachedContent: agent.model.cachedContent }
      : {}),
  };

  let finalRequest = agent.hooks?.beforeModel
    ? await agent.hooks.beforeModel(request, {
        runId,
        turn: state.turn,
        identity,
        state,
      })
    : request;

  const resolveManagedRequest = async (): Promise<ModelRequest> => {
    if (!managedRequestRecord) return finalRequest;
    const messageId = managedRequestRecord.forMessageId;
    const required = managedPolicy.required;
    if (!session.managedMemory || session.managedMemory.available === false) {
      session.emit({
        type: "context.managed_memory_failed",
        runId,
        turn: state.turn,
        messageId,
        phase: "resolve",
        reason: "store_unavailable",
        required,
      });
      if (required) {
        throw new ManagedMemoryUnavailableError(
          "Required managed memory store is unavailable",
        );
      }
      return finalRequest;
    }
    try {
      const resolution = await session.managedMemory.resolve({
        runId,
        ...(state.threadId !== undefined ? { threadId: state.threadId } : {}),
        turn: state.turn,
        identity,
        forMessageId: managedRequestRecord.forMessageId,
        references: structuredClone([...managedRequestRecord.references]),
        maxTokens: managedPolicy.maxTokens,
      });
      const filtered = filterManagedMemoryResolution(
        managedRequestRecord.references,
        resolution,
      );
      const block = formatManagedMemoryBlock(filtered.entries, managedPolicy.maxTokens);
      const resolvedCount = block?.includedCount ?? 0;
      const estimatedTokens = block?.estimatedTokens ?? 0;
      session.emit({
        type: "context.managed_memory_resolved",
        runId,
        turn: state.turn,
        messageId,
        retrievalId: managedRequestRecord.id,
        resolvedCount,
        droppedCount: Math.max(0, managedRequestRecord.references.length - resolvedCount),
        estimatedTokens,
        required,
      });
      if (!block || !block.content) return finalRequest;
      return {
        ...finalRequest,
        messages: injectManagedMemoryMessage(
          finalRequest.messages,
          managedRequestRecord.forMessageId,
          block.content,
        ),
      };
    } catch (err) {
      if (err instanceof ReplayCrashError) throw err;
      session.emit({
        type: "context.managed_memory_failed",
        runId,
        turn: state.turn,
        messageId,
        phase: "resolve",
        reason: "resolve_failed",
        required,
      });
      if (required) {
        throw err instanceof ManagedMemoryUnavailableError
          ? err
          : new ManagedMemoryUnavailableError(
              "Required managed memory resolution failed",
              err,
            );
      }
      return finalRequest;
    }
  };

  let response: ModelResponse;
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

    response = await Promise.race([
      executionAdapter.executeStep<ModelResponse>(
        {
          opId: modelOpId,
          runId,
          turn: state.turn,
          kind: "model",
          stateSnapshot: structuredClone(state),
        },
        async () => {
          const requestForModel = await resolveManagedRequest();
          return generateWithRetry(
            session,
            requestForModel,
            {
              signal: stepSignal,
              onDelta: (delta) => {
                scrubber.push(delta.delta);
              },
              onToolCallDelta: (delta) => {
                session.emit({
                  type: "tool_call.delta",
                  runId,
                  turn: state.turn,
                  index: delta.index,
                  ...(delta.callId !== undefined ? { callId: delta.callId } : {}),
                  ...(delta.name !== undefined ? { name: delta.name } : {}),
                  ...(delta.argumentsDelta !== undefined
                    ? { argumentsDelta: delta.argumentsDelta }
                    : {}),
                });
              },
              onReasoningDelta: (delta) => {
                session.emit({
                  type: "reasoning.delta",
                  runId,
                  turn: state.turn,
                  messageId: assistantMessageId,
                  delta: session.redactor.redactString(delta.delta),
                });
              },
            },
            {
              model: step.model,
              toolPriority: toolPriorityForSession(session),
            },
          );
        },
      ),
      steerRace,
    ]);
    session.recentlyActivatedTools.clear();
    scrubber.flush();
    if (agent.hooks?.afterModel) {
      response = await agent.hooks.afterModel(response, {
        runId,
        turn: state.turn,
        identity,
        state,
      });
    }
    // Compatibility for providers that return tool calls as DSML text in the
    // content field instead of structured tool_calls.
    const dsml = parseDsmlToolCalls(response.content);
    if (dsml.toolCalls.length > 0 || dsml.content !== response.content) {
      response = {
        ...response,
        content: dsml.content,
        ...(dsml.toolCalls.length > 0
          ? {
              toolCalls: [...response.toolCalls, ...dsml.toolCalls],
              finishReason: "tool_calls" as const,
            }
          : {}),
      };
    }
    modelSpan.end({ finishReason: response.finishReason, totalTokens: response.usage.totalTokens });
  } catch (err) {
    if (err instanceof SteerInterruptSignal || session.pendingSteers.length > 0) {
      modelSpan.end({ steered: true });
      await flushPendingSteers(session);
      return undefined;
    }
    modelSpan.end({ error: true });
    throw err;
  } finally {
    cleanup();
  }

  assertNotAborted(session.signal);

  recordModelUsage(session, response.usage);
  session.emit({
    type: "turn.completed",
    runId,
    turn: state.turn,
    usage: response.usage,
  });

  const cleanContent = session.redactor.redactString(response.content);
  const assistantMsg = {
    id: assistantMessageId,
    role: "assistant" as const,
    content: cleanContent,
    ...(response.reasoning ? { parts: [{ type: "reasoning" as const, text: response.reasoning }] } : {}),
    ...(response.toolCalls.length > 0
      ? { toolCalls: structuredClone([...response.toolCalls]) }
      : {}),
  };
  state.messages.push(assistantMsg);
  session.emit({
    type: "message.completed",
    runId,
    turn: state.turn,
    messageId: assistantMessageId,
    role: "assistant",
    content: cleanContent,
    toolCalls: structuredClone([...response.toolCalls]),
  });
  session.emit({ type: "step.completed", runId, turn: state.turn, step: "model" });

  if (session.pendingSteers.length > 0) {
    await flushPendingSteers(session, response.toolCalls);
    return undefined;
  }

  const afterModelBudget = evaluateBudget({
    counters: state.counters,
    limits,
    nextTurn: state.turn + 1,
    elapsedMs: Date.now() - session.startedAtMs,
    pricingKnown: session.pricingKnown,
  });
  if (
    afterModelBudget.exhausted.length > 0 &&
    session.wrapUpReason === undefined
  ) {
    session.wrapUpReason = afterModelBudget.exhausted[0]!;
    session.emit({
      type: "run.wrapup_started",
      runId,
      turn: state.turn,
      reason: session.wrapUpReason,
    });
  }

  if (response.toolCalls.length === 0) {
    if (agent.outputSchema) {
      const issues = validateOutput(cleanContent, agent.outputSchema);
      if (issues.length > 0) {
        session.outputAttempts += 1;
        session.emit({
          type: "output.invalid",
          runId,
          turn: state.turn,
          attempt: session.outputAttempts,
          issues,
        });
        const maxAttempts = agent.outputRetries ?? 2;
        if (session.outputAttempts <= maxAttempts) {
          state.messages.push({
            id: session.newId("user"),
            role: "user",
            content: `Your previous response did not match the required output schema. Fix it and respond with valid JSON only.\n${JSON.stringify(issues)}`,
          });
          await setRunStatus(session, "BuildingContext");
          return undefined;
        }
        return settleFailed(
          session,
          new OutputValidationError("Model output did not match outputSchema", issues),
        );
      }
    }

    if (agent.stopWhen?.({ runId, turn: state.turn, state, response })) {
      return settleCompleted(
        session,
        ensureFinalOutput(cleanContent, session),
        completedFinishReason(response, session),
      );
    }

    const output = agent.hooks?.onOutput
      ? await agent.hooks.onOutput(cleanContent, { runId, turn: state.turn, identity, state })
      : cleanContent;

    const nextFollowUp = session.pendingFollowUps.shift();
    if (nextFollowUp !== undefined) {
      state.messages.push({
        id: session.newId("user"),
        role: "user",
        content: session.redactor.redactString(nextFollowUp),
      });
      await setRunStatus(session, "BuildingContext");
      return undefined;
    }
    return settleCompleted(
      session,
      ensureFinalOutput(output, session),
      completedFinishReason(response, session),
    );
  }

  if (session.wrapUpReason !== undefined) {
    for (const tc of response.toolCalls) {
      await recordSkippedToolCall(session, tc, "Budget wrap-up: tools are disabled");
    }
    return settleCompleted(
      session,
      ensureFinalOutput(cleanContent, session),
      "budget",
    );
  }

  if (agent.stopWhen?.({ runId, turn: state.turn, state, response })) {
    return settleCompleted(session, cleanContent, "stop");
  }

  await setRunStatus(session, "ExecutingActions");
  session.emit({ type: "step.started", runId, turn: state.turn, step: "tools" });
  try {
    const suspended = await runActionBatch(session, response.toolCalls, 0, false);
    session.emit({ type: "step.completed", runId, turn: state.turn, step: "tools" });
    if (suspended) return suspended;
    return undefined;
  } catch (err) {
    if (err instanceof HandoffSignal) {
      session.emit({ type: "step.completed", runId, turn: state.turn, step: "tools" });
      return settleHandoff(session, err.request);
    }
    throw err;
  }
}

async function recordSkippedToolCall(
  session: RunSession,
  call: ToolCallRequest,
  reason: string,
): Promise<void> {
  session.state.messages.push({
    id: session.newId("tool"),
    role: "tool",
    callId: call.callId,
    toolName: call.name,
    content: { skipped: true, reason },
    isError: true,
  });
}

function validateOutput(
  content: string,
  schema: NonNullable<RunSession["agent"]["outputSchema"]>,
): { path: string; message: string }[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    return [{ path: "$", message: "Output is not valid JSON" }];
  }
  const result = validateJsonSchema(parsed, schema);
  return result.valid ? [] : result.issues.map((issue) => ({ path: issue.path, message: issue.message }));
}

export class DefaultToolLoopStrategy implements ExecutionStrategy {
  readonly id = "tool-calling-loop";

  async execute(ctx: StrategyExecutionContext): Promise<RunOutcome> {
    while (!isTerminalStatus(ctx.state.status)) {
      const outcome = await ctx.runNextLoopIteration();
      if (outcome) {
        return outcome;
      }
    }

    return {
      status: "Failed",
      runId: ctx.runId,
      error: { code: "UNEXPECTED_TERMINATION", message: "Loop exited unexpectedly", retryable: false },
      counters: structuredClone(ctx.state.counters),
      state: structuredClone(ctx.state),
    };
  }
}

export async function runToolCallingLoop(
  session: RunSession,
  strategy: ExecutionStrategy = new DefaultToolLoopStrategy(),
): Promise<RunOutcome> {
  return strategy.execute({
    runId: session.runId,
    agent: session.agent,
    identity: session.identity,
    state: session.state,
    signal: session.signal,
    runNextLoopIteration: () => runLoopIteration(session),
  });
}
