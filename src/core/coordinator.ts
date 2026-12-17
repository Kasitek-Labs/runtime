import {
  ReplayCrashError,
  RunCancelledError,
  ValidationError,
  type AgentDefinition,
  type ApprovalDecision,
  type ApprovalReviewer,
  type ApprovalStore,
  type ChildRunRequest,
  type DelegationPort,
  type ExecutionAdapter,
  type ExecutionStrategy,
  type KnowledgePort,
  type ManagedMemoryPort,
  type MemoryPort,
  type ModelProviderPort,
  type RunEvent,
  type RunHandle,
  type RunIdentity,
  type RunInput,
  type RunOutcome,
  type RunSource,
  type RunState,
  type TelemetrySink,
} from "../contracts/index.js";
import {
  assertNotAborted,
  computeChildLimits,
  evaluateBudget,
  narrowChildIdentity,
  resolveSafetyLimits,
} from "../policy/index.js";
import { resumePendingApproval } from "./action-executor.js";
import { runToolCallingLoop } from "./loop-strategy.js";
import { buildChildRunOpId } from "./op-id.js";
import { withHandoffTools } from "./handoff.js";
import {
  buildInitialMessages,
  createRunSession,
  setRunStatus,
  settleCancelled,
  settleFailed,
  toErrorMessage,
  validateAgentDefinition,
  type RunSession,
} from "./run-context.js";

export interface ExecuteRunParams {
  agent: AgentDefinition;
  input: RunInput;
  identity: RunIdentity;
  model: ModelProviderPort;
  executionAdapter: ExecutionAdapter;
  memory?: MemoryPort;
  managedMemory?: ManagedMemoryPort;
  knowledge?: KnowledgePort;
  telemetry?: TelemetrySink;
  strategy?: ExecutionStrategy;
  signal?: AbortSignal;
  onEvent?: (event: RunEvent) => void;
  resumeFromState?: RunState;
  approvalDecision?: ApprovalDecision | readonly ApprovalDecision[];
  approvalStore?: ApprovalStore;
  approvalReviewer?: ApprovalReviewer;
  deps?: unknown;
  askParent?: (question: string) => Promise<string>;
  source?: RunSource;
}

function linkSignals(parent: AbortSignal, child?: AbortSignal): AbortController {
  const controller = new AbortController();
  const forwardParent = () => controller.abort(parent.reason);
  const forwardChild = () => controller.abort(child?.reason);

  if (parent.aborted) {
    forwardParent();
  } else {
    parent.addEventListener("abort", forwardParent, { once: true });
  }
  if (child) {
    if (child.aborted) {
      forwardChild();
    } else {
      child.addEventListener("abort", forwardChild, { once: true });
    }
  }
  return controller;
}

function createParentDelegationPort(
  session: RunSession,
  params: ExecuteRunParams,
): DelegationPort {
  let childSeq = 0;

  return {
    async runChild(request: ChildRunRequest): Promise<RunOutcome> {
      childSeq += 1;
      const childRunId = buildChildRunOpId(
        session.runId,
        request.parentTurn,
        childSeq,
      );
      const childIdentity = narrowChildIdentity(session.identity, request.identity.grants);
      const childLimits = computeChildLimits(
        session.agent.limits,
        session.state.counters,
        request.agent.limits,
      );
      const linked = linkSignals(session.signal, request.signal);

      session.emit({
        type: "run.delegated",
        runId: session.runId,
        parentRunId: session.runId,
        childRunId,
        childAgentId: request.agent.id,
        turn: request.parentTurn,
      });

      const childOutcome = await session.executionAdapter.executeStep<RunOutcome>(
        {
          opId: childRunId,
          runId: session.runId,
          turn: request.parentTurn,
          kind: "child-run",
          stateSnapshot: structuredClone(session.state),
        },
        () =>
          executeAgentRun({
            agent: {
              ...request.agent,
              ...(childLimits ? { limits: childLimits } : {}),
            },
            input: {
              ...request.input,
              runId: childRunId,
              ...(request.input.threadId === undefined && session.state.threadId !== undefined
                ? { threadId: session.state.threadId }
                : {}),
            },
            identity: childIdentity,
            model: params.model,
            executionAdapter: params.executionAdapter,
            memory: params.memory,
            managedMemory: params.managedMemory,
            knowledge: params.knowledge,
            telemetry: params.telemetry,
            strategy: params.strategy,
            signal: linked.signal,
            onEvent: params.onEvent,
            ...(params.deps !== undefined ? { deps: params.deps } : {}),
            ...(params.source ? { source: params.source } : {}),
          }),
      );

      // Roll child usage and cost into parent counters
      session.state.counters.inputTokens += childOutcome.counters.inputTokens;
      session.state.counters.outputTokens += childOutcome.counters.outputTokens;
      session.state.counters.totalTokens += childOutcome.counters.totalTokens;
      session.state.counters.cachedInputTokens += childOutcome.counters.cachedInputTokens;
      session.state.counters.costUsd += childOutcome.counters.costUsd;

      const childBudget = evaluateBudget({
        counters: session.state.counters,
        limits: resolveSafetyLimits(session.agent.limits, session.agent.budget),
        nextTurn: session.state.turn + 1,
        elapsedMs: Date.now() - session.startedAtMs,
        pricingKnown: session.pricingKnown,
      });
      if (childBudget.exhausted.length > 0) {
        session.wrapUpReason = session.wrapUpReason ?? childBudget.exhausted[0];
      }
      return childOutcome;
    },
  };
}

async function driveSession(
  session: RunSession,
  params: ExecuteRunParams,
): Promise<RunOutcome> {
  const { agent, input, resumeFromState, approvalDecision, strategy } = params;

  try {
    session.emit({
      type: "run.started",
      runId: session.runId,
      agentId: agent.id,
      timestampMs: Date.now(),
    });

    session.toolMap = new Map([
      ...session.toolMap,
      ...validateAgentDefinition(session.agent),
    ]);
    assertNotAborted(session.signal);

    if (resumeFromState) {
      if (resumeFromState.status === "Waiting") {
        const suspended = await resumePendingApproval(session, approvalDecision);
        if (suspended) return suspended;
      } else if (resumeFromState.status === "Paused") {
        await setRunStatus(session, "BuildingContext");
      } else {
        throw new ValidationError(
          `Cannot resume run "${resumeFromState.runId}" from status "${resumeFromState.status}"`,
        );
      }
    } else {
      await setRunStatus(session, "Preparing");
      const effectiveInput = agent.hooks?.onInput
        ? await agent.hooks.onInput(input, {
            runId: session.runId,
            turn: 0,
            identity: session.identity,
            state: session.state,
          })
        : input;
      session.state.messages = buildInitialMessages(effectiveInput, session.source);
      assertNotAborted(session.signal);
      await setRunStatus(session, "BuildingContext");
    }

    return await runToolCallingLoop(session, strategy);
  } catch (err) {
    if (err instanceof ReplayCrashError) {
      throw err;
    }
    if (err instanceof RunCancelledError || session.signal.aborted) {
      return settleCancelled(session, toErrorMessage(err));
    }
    return settleFailed(session, err);
  }
}

export function startAgentRun(params: ExecuteRunParams): RunHandle {
  const runId =
    params.resumeFromState?.runId ??
    params.input.runId ??
    params.source?.id("run") ??
    crypto.randomUUID();
  const agent = withHandoffTools(params.agent);
  const session = createRunSession({
    runId,
    agent,
    identity: params.identity,
    model: params.model,
    executionAdapter: params.executionAdapter,
    memory: params.memory,
    managedMemory: params.managedMemory,
    knowledge: params.knowledge,
    telemetry: params.telemetry,
    signal: params.signal,
    onEvent: params.onEvent,
    resumeFromState: params.resumeFromState,
    ...(params.input.compaction ? { seedCompaction: params.input.compaction } : {}),
    ...(params.input.loadedTools ? { seedLoadedTools: params.input.loadedTools } : {}),
    ...(params.input.approvalDecisions
      ? { seedApprovalDecisions: params.input.approvalDecisions }
      : {}),
    ...(params.input.threadId !== undefined ? { threadId: params.input.threadId } : {}),
    ...(params.source ? { source: params.source } : {}),
    ...(params.deps !== undefined ? { deps: params.deps } : {}),
    ...(params.askParent ? { askParent: params.askParent } : {}),
    ...(params.approvalStore ? { approvalStore: params.approvalStore } : {}),
    ...(params.approvalReviewer ? { approvalReviewer: params.approvalReviewer } : {}),
  });
  session.delegate = createParentDelegationPort(session, params);

  const result = driveSession(session, params);

  return {
    runId,
    state: session.state,
    result,
    steer: (message: string) => session.steer(message),
    followUp: (message: string) => session.followUp(message),
    cancel: (reason?: string) => session.cancel(reason),
  };
}

export async function executeAgentRun(params: ExecuteRunParams): Promise<RunOutcome> {
  return startAgentRun(params).result;
}
