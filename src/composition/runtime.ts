import { LocalExecutionAdapter } from "../adapters/execution/local.js";
import type {
  AgentDefinition,
  ApprovalDecision,
  ApprovalReviewer,
  ApprovalStore,
  ExecutionAdapter,
  ExecutionStrategy,
  FollowUpResult,
  KnowledgePort,
  ManagedMemoryPort,
  MemoryPort,
  ModelProviderPort,
  RunEvent,
  RunHandle,
  RunIdentity,
  RunInput,
  RunOutcome,
  RunSource,
  RunState,
  RunStream,
  SteerResult,
  TelemetrySink,
} from "../contracts/index.js";
import { executeAgentRun, startAgentRun } from "../core/index.js";

export interface AgentRuntimeConfig {
  model: ModelProviderPort;
  executionAdapter?: ExecutionAdapter;
  defaultIdentity?: RunIdentity;
  memory?: MemoryPort;
  managedMemory?: ManagedMemoryPort;
  knowledge?: KnowledgePort;
  telemetry?: TelemetrySink;
  strategy?: ExecutionStrategy;
  deps?: unknown;
  source?: RunSource;
  approvalStore?: ApprovalStore;
  approvalReviewer?: ApprovalReviewer;
}

export interface RunOptions {
  identity?: RunIdentity;
  model?: ModelProviderPort;
  executionAdapter?: ExecutionAdapter;
  memory?: MemoryPort;
  managedMemory?: ManagedMemoryPort;
  knowledge?: KnowledgePort;
  telemetry?: TelemetrySink;
  strategy?: ExecutionStrategy;
  deps?: unknown;
  signal?: AbortSignal;
  onEvent?: (event: RunEvent) => void;
  source?: RunSource;
  approvalStore?: ApprovalStore;
  approvalReviewer?: ApprovalReviewer;
}

export interface ResumeOptions extends RunOptions {
  approvalDecision?: ApprovalDecision | readonly ApprovalDecision[];
}

class AsyncEventStream implements RunStream {
  private readonly queue: RunEvent[] = [];
  private waiter: ((done: boolean) => void) | undefined;
  private finished = false;
  private handle!: RunHandle;
  readonly runId: string;
  readonly result: Promise<RunOutcome>;

  get state() {
    return this.handle.state;
  }

  constructor(factory: (emit: (event: RunEvent) => void) => RunHandle) {
    this.handle = factory((event) => {
      this.push(event);
    });
    this.runId = this.handle.runId;
    this.result = this.handle.result.finally(() => {
      this.close();
    });
  }

  steer(message: string): Promise<SteerResult> {
    return this.handle.steer(message);
  }

  followUp(message: string): Promise<FollowUpResult> {
    return this.handle.followUp(message);
  }

  cancel(reason?: string): void {
    this.handle.cancel(reason);
  }

  private push(event: RunEvent): void {
    if (this.finished) return;
    this.queue.push(event);
    if (this.waiter) {
      const resolve = this.waiter;
      this.waiter = undefined;
      resolve(false);
    }
  }

  private close(): void {
    this.finished = true;
    if (this.waiter) {
      const resolve = this.waiter;
      this.waiter = undefined;
      resolve(true);
    }
  }

  async *[Symbol.asyncIterator](): AsyncIterator<RunEvent> {
    while (true) {
      while (this.queue.length > 0) {
        yield this.queue.shift()!;
      }
      if (this.finished) {
        return;
      }
      await new Promise<boolean>((resolve) => {
        this.waiter = resolve;
      });
    }
  }
}

const DEFAULT_IDENTITY: RunIdentity = {
  principalId: "anonymous",
  grants: [],
};

export class AgentRuntime {
  private readonly defaultModel: ModelProviderPort;
  private readonly defaultExecutionAdapter: ExecutionAdapter;
  private readonly defaultIdentity: RunIdentity;
  private readonly defaultMemory?: MemoryPort;
  private readonly defaultManagedMemory?: ManagedMemoryPort;
  private readonly defaultKnowledge?: KnowledgePort;
  private readonly defaultTelemetry?: TelemetrySink;
  private readonly defaultStrategy?: ExecutionStrategy;
  private readonly defaultDeps?: unknown;
  private readonly defaultSource?: RunSource;
  private readonly defaultApprovalStore?: ApprovalStore;
  private readonly defaultApprovalReviewer?: ApprovalReviewer;

  constructor(config: AgentRuntimeConfig) {
    this.defaultModel = config.model;
    this.defaultExecutionAdapter = config.executionAdapter ?? new LocalExecutionAdapter();
    this.defaultIdentity = config.defaultIdentity ?? DEFAULT_IDENTITY;
    this.defaultMemory = config.memory;
    this.defaultManagedMemory = config.managedMemory;
    this.defaultKnowledge = config.knowledge;
    this.defaultTelemetry = config.telemetry;
    this.defaultStrategy = config.strategy;
    this.defaultDeps = config.deps;
    this.defaultSource = config.source;
    this.defaultApprovalStore = config.approvalStore;
    this.defaultApprovalReviewer = config.approvalReviewer;
  }

  start(agent: AgentDefinition, input: RunInput, options: RunOptions = {}): RunHandle {
    return startAgentRun({
      agent,
      input,
      identity: options.identity ?? this.defaultIdentity,
      model: options.model ?? this.defaultModel,
      executionAdapter: options.executionAdapter ?? this.defaultExecutionAdapter,
      memory: options.memory ?? this.defaultMemory,
      managedMemory: options.managedMemory ?? this.defaultManagedMemory,
      knowledge: options.knowledge ?? this.defaultKnowledge,
      telemetry: options.telemetry ?? this.defaultTelemetry,
      strategy: options.strategy ?? this.defaultStrategy,
      deps: options.deps ?? this.defaultDeps,
      signal: options.signal,
      onEvent: options.onEvent,
      approvalStore: options.approvalStore ?? this.defaultApprovalStore,
      approvalReviewer: options.approvalReviewer ?? this.defaultApprovalReviewer,
      ...(options.source ?? this.defaultSource
        ? { source: options.source ?? this.defaultSource }
        : {}),
    });
  }

  run(agent: AgentDefinition, input: RunInput, options: RunOptions = {}): Promise<RunOutcome> {
    return this.start(agent, input, options).result;
  }

  stream(agent: AgentDefinition, input: RunInput, options: RunOptions = {}): RunStream {
    return new AsyncEventStream((emit) =>
      startAgentRun({
        agent,
        input,
        identity: options.identity ?? this.defaultIdentity,
        model: options.model ?? this.defaultModel,
        executionAdapter: options.executionAdapter ?? this.defaultExecutionAdapter,
        memory: options.memory ?? this.defaultMemory,
        knowledge: options.knowledge ?? this.defaultKnowledge,
        telemetry: options.telemetry ?? this.defaultTelemetry,
        strategy: options.strategy ?? this.defaultStrategy,
        deps: options.deps ?? this.defaultDeps,
        signal: options.signal,
        approvalStore: options.approvalStore ?? this.defaultApprovalStore,
        approvalReviewer: options.approvalReviewer ?? this.defaultApprovalReviewer,
        ...(options.source ?? this.defaultSource
          ? { source: options.source ?? this.defaultSource }
          : {}),
        onEvent: (event) => {
          emit(event);
          options.onEvent?.(event);
        },
      }),
    );
  }

  resume(
    agent: AgentDefinition,
    state: RunState,
    options: ResumeOptions = {},
  ): Promise<RunOutcome> {
    return executeAgentRun({
      agent,
      input: { runId: state.runId },
      identity: options.identity ?? this.defaultIdentity,
      model: options.model ?? this.defaultModel,
      executionAdapter: options.executionAdapter ?? this.defaultExecutionAdapter,
      memory: options.memory ?? this.defaultMemory,
      managedMemory: options.managedMemory ?? this.defaultManagedMemory,
      knowledge: options.knowledge ?? this.defaultKnowledge,
      telemetry: options.telemetry ?? this.defaultTelemetry,
      strategy: options.strategy ?? this.defaultStrategy,
      deps: options.deps ?? this.defaultDeps,
      signal: options.signal,
      onEvent: options.onEvent,
      approvalStore: options.approvalStore ?? this.defaultApprovalStore,
      approvalReviewer: options.approvalReviewer ?? this.defaultApprovalReviewer,
      ...(options.source ?? this.defaultSource
        ? { source: options.source ?? this.defaultSource }
        : {}),
      resumeFromState: state,
      approvalDecision: options.approvalDecision,
    });
  }
}

export function createAgentRuntime(config: AgentRuntimeConfig): AgentRuntime {
  return new AgentRuntime(config);
}

export function runAgent(
  agent: AgentDefinition,
  input: RunInput,
  config: AgentRuntimeConfig & RunOptions,
): Promise<RunOutcome> {
  const runtime = createAgentRuntime(config);
  return runtime.run(agent, input, {
    identity: config.identity,
    deps: config.deps,
    signal: config.signal,
    onEvent: config.onEvent,
    ...(config.source ? { source: config.source } : {}),
  });
}

export function streamAgent(
  agent: AgentDefinition,
  input: RunInput,
  config: AgentRuntimeConfig & RunOptions,
): RunStream {
  const runtime = createAgentRuntime(config);
  return runtime.stream(agent, input, {
    identity: config.identity,
    deps: config.deps,
    signal: config.signal,
    onEvent: config.onEvent,
  });
}
