import {
  ValidationError,
  ReplayCrashError,
  type AgentDefinition,
  type AgentMessage,
  type AgentSessionDescriptor,
  type AgentSessionHandle,
  type AgentSessionMode,
  type AgentSessionPolicy,
  type AgentSessionPort,
  type AgentSessionStatus,
  type AgentSessionStore,
  type ApprovalDecision,
  type ContextFork,
  type ExecutionAdapter,
  type HandoffRequest,
  type HandoffResult,
  type JsonObject,
  type KnowledgePort,
  type ManagedMemoryPort,
  type MemoryPort,
  type ModelProviderPort,
  type RunEvent,
  type RunHandle,
  type RunIdentity,
  type RunOutcome,
  type RunState,
  type SpawnRequest,
  type TelemetrySink,
  HandoffLoopError,
  MailboxFullError,
  SessionLimitError,
  UnknownSessionError,
  type WaitOptions,
} from "../contracts/index.js";
import { startAgentRun } from "./coordinator.js";
import { buildHandoffInput } from "./handoff-context.js";
import { narrowChildIdentity } from "../policy/index.js";

const DEFAULT_POLICY: Required<
  Pick<
    AgentSessionPolicy,
    | "maxDepth"
    | "maxFanOut"
    | "maxConcurrentSessions"
    | "maxHandoffs"
    | "maxMessageBytes"
    | "maxMailbox"
    | "reserveRatio"
    | "reserveCapTokens"
  >
> & {
  allowedAgentIds?: readonly string[];
  allowCrossPrincipal?: boolean;
  delivery?: "next-turn" | "interrupt" | "manual";
} = {
  maxDepth: 3,
  maxFanOut: 4,
  maxConcurrentSessions: 4,
  maxHandoffs: 3,
  maxMessageBytes: 256 * 1024,
  maxMailbox: 100,
  reserveRatio: 0.2,
  reserveCapTokens: 32_000,
  delivery: "next-turn" as const,
};

function endpoint(sessionId: string, agentId: string, kind: "agent" | "user" | "system") {
  return { sessionId, agentId, kind };
}

function message(
  sessionId: string,
  from: ReturnType<typeof endpoint>,
  to: ReturnType<typeof endpoint>,
  type: AgentMessage["type"],
  content: string,
  extra: Partial<AgentMessage> = {},
): AgentMessage {
  return {
    id: crypto.randomUUID(),
    sessionId,
    from,
    to,
    type,
    content,
    createdAtMs: Date.now(),
    ...extra,
  };
}

export class InMemoryAgentSessionStore implements AgentSessionStore {
  private readonly sessions = new Map<string, AgentSessionDescriptor>();
  private readonly messages = new Map<string, AgentMessage[]>();
  private readonly states = new Map<string, RunState>();

  async create(descriptor: AgentSessionDescriptor): Promise<void> {
    this.sessions.set(descriptor.sessionId, structuredClone(descriptor));
    if (!this.messages.has(descriptor.sessionId)) this.messages.set(descriptor.sessionId, []);
  }
  async get(sessionId: string): Promise<AgentSessionDescriptor | undefined> {
    const found = this.sessions.get(sessionId);
    return found ? structuredClone(found) : undefined;
  }
  async update(descriptor: AgentSessionDescriptor): Promise<void> {
    this.sessions.set(descriptor.sessionId, structuredClone(descriptor));
  }
  async appendMessage(sessionId: string, entry: AgentMessage): Promise<void> {
    const list = this.messages.get(sessionId) ?? [];
    if (list.some((existing) => existing.id === entry.id)) return;
    list.push(structuredClone(entry));
    this.messages.set(sessionId, list);
  }
  async listMessages(sessionId: string): Promise<readonly AgentMessage[]> {
    return (this.messages.get(sessionId) ?? []).map((entry) => structuredClone(entry));
  }
  async list(owner?: { rootSessionId?: string; parentSessionId?: string }): Promise<readonly AgentSessionDescriptor[]> {
    return [...this.sessions.values()]
      .filter((descriptor) => {
        if (owner?.rootSessionId && descriptor.rootSessionId !== owner.rootSessionId) return false;
        if (owner?.parentSessionId && descriptor.parentSessionId !== owner.parentSessionId) return false;
        return true;
      })
      .map((descriptor) => structuredClone(descriptor));
  }
  async saveState(sessionId: string, state: RunState): Promise<void> {
    this.states.set(sessionId, structuredClone(state));
  }
  async loadState(sessionId: string): Promise<RunState | undefined> {
    const state = this.states.get(sessionId);
    return state ? structuredClone(state) : undefined;
  }
  async close(sessionId: string): Promise<void> {
    const descriptor = this.sessions.get(sessionId);
    if (descriptor) {
      descriptor.status = "closed";
      descriptor.updatedAtMs = Date.now();
      this.sessions.set(sessionId, descriptor);
    }
    // Keep messages for durable replay/attach; only status changes on close.
  }
}

export interface LocalAgentSessionPortOptions {
  model: ModelProviderPort;
  executionAdapter: ExecutionAdapter;
  identity: RunIdentity;
  agents?: Record<string, AgentDefinition>;
  memory?: MemoryPort;
  managedMemory?: ManagedMemoryPort;
  knowledge?: KnowledgePort;
  telemetry?: TelemetrySink;
  policy?: AgentSessionPolicy;
  store?: AgentSessionStore;
  onEvent?: (event: RunEvent) => void;
  deps?: unknown;
  budget?: { maxTotalTokens?: number; maxCostUsd?: number };
}

class LocalAgentSession implements AgentSessionHandle {
  descriptor: AgentSessionDescriptor;
  private child?: RunHandle;
  private childState?: RunState;
  private readonly messages: AgentMessage[] = [];
  private readonly store: AgentSessionStore;
  private readonly port: LocalAgentSessionPort;
  private readonly agent: AgentDefinition;
  private readonly identity: RunIdentity;
  private readonly context: ContextFork;
  private pending: Array<(value: AgentMessage | RunOutcome | undefined) => void> = [];
  private completionWaiters: Array<(value: RunOutcome | undefined) => void> = [];
  private lastOutcome?: RunOutcome;
  private sendSeq = 0;
  private closing = false;
  private reservationReleased = false;
  private readonly questionAnswers = new Map<string, (answer: string) => void>();

  constructor(params: {
    descriptor: AgentSessionDescriptor;
    port: LocalAgentSessionPort;
    store: AgentSessionStore;
    agent: AgentDefinition;
    identity: RunIdentity;
    context: ContextFork;
  }) {
    this.descriptor = params.descriptor;
    this.port = params.port;
    this.store = params.store;
    this.agent = params.agent;
    this.identity = params.identity;
    this.context = params.context;
  }

  private async setStatus(status: AgentSessionStatus): Promise<void> {
    if (this.closing && status !== "closed") return;
    this.descriptor.status = status;
    this.descriptor.updatedAtMs = Date.now();
    await this.store.update(this.descriptor);
    this.port.emit({
      type: "session.status",
      runId: this.descriptor.runId ?? this.descriptor.sessionId,
      sessionId: this.descriptor.sessionId,
      status,
    });
  }

  async push(entry: AgentMessage): Promise<void> {
    if (entry.sequence === undefined) {
      const stored = await this.store.listMessages(this.descriptor.sessionId);
      entry.sequence =
        stored.reduce((max, item) => Math.max(max, item.sequence ?? 0), 0) + 1;
    }
    if (this.messages.length >= this.port.policy.maxMailbox) {
      throw new MailboxFullError(
        `Mailbox for session ${this.descriptor.sessionId} is full (${this.port.policy.maxMailbox})`,
      );
    }
    this.messages.push(entry);
    await this.store.appendMessage(this.descriptor.sessionId, entry);
    const eventType =
      entry.type === "question"
        ? "session.question"
        : entry.type === "answer"
          ? "session.answer"
          : entry.type === "result"
            ? "session.result"
            : entry.type === "progress"
              ? "session.progress"
              : "session.message";
    this.port.emit({
      type: eventType,
      runId: this.descriptor.runId ?? this.descriptor.sessionId,
      sessionId: this.descriptor.sessionId,
      message: entry,
    } as RunEvent);
    const waiter = this.pending.shift();
    if (waiter) waiter(entry);
  }

  private askParentForChild(question: string): Promise<string> {
    const parentId = this.descriptor.parentSessionId;
    if (!parentId) throw new ValidationError("Session has no parent to ask");
    const parent = this.port.getSession(parentId);
    if (!parent) throw new ValidationError(`Unknown parent session "${parentId}"`);
    return parent.requestAnswer(question, this.descriptor.sessionId, this.agent.id);
  }

  private async startRun(
    inputPrompt: string,
    options: { runId?: string } = {},
  ): Promise<RunHandle> {
    const handle = startAgentRun({
      agent: this.agent,
      input: {
        prompt: inputPrompt,
        ...(options.runId !== undefined ? { runId: options.runId } : {}),
      },
      identity: this.identity,
      model: this.port.model,
      executionAdapter: this.port.executionAdapter,
      ...(this.port.memory ? { memory: this.port.memory } : {}),
      ...(this.port.managedMemory ? { managedMemory: this.port.managedMemory } : {}),
      ...(this.port.knowledge ? { knowledge: this.port.knowledge } : {}),
      ...(this.port.telemetry ? { telemetry: this.port.telemetry } : {}),
      ...(this.port.deps !== undefined ? { deps: this.port.deps } : {}),
      ...(this.descriptor.parentSessionId !== undefined
        ? { askParent: (question: string) => this.askParentForChild(question) }
        : {}),
      onEvent: (event) => this.handleChildEvent(event),
    });
    this.child = handle;
    this.descriptor.runId = handle.runId;
    this.lastOutcome = undefined;
    void this.store.update(this.descriptor);
    void handle.result
      .then((outcome) => this.handleOutcome(outcome))
      .catch((error: unknown) => this.handleRunFailure(error, handle));
    return handle;
  }

  private async handleRunFailure(error: unknown, handle: RunHandle): Promise<void> {
    if (error instanceof ReplayCrashError) {
      this.childState = structuredClone(handle.state);
      this.descriptor.status = "paused";
      this.descriptor.crashedOpId = error.opId;
      this.descriptor.updatedAtMs = Date.now();
      await this.store.saveState(this.descriptor.sessionId, handle.state);
      await this.store.update(this.descriptor);
      this.port.emit({
        type: "session.status",
        runId: handle.runId,
        sessionId: this.descriptor.sessionId,
        status: "paused",
      });
      const paused: RunOutcome = {
        status: "Paused",
        runId: handle.runId,
        reason: "crash",
        counters: structuredClone(handle.state.counters),
        internal: true,
        state: structuredClone(handle.state),
      };
      this.lastOutcome = paused;
      const waiter = this.pending.shift();
      if (waiter) waiter(paused);
      for (const completionWaiter of this.completionWaiters.splice(0)) {
        completionWaiter(paused);
      }
      return;
    }
    this.descriptor.status = "failed";
    this.descriptor.updatedAtMs = Date.now();
    await this.store.update(this.descriptor);
    const message =
      error instanceof Error ? error.message : `Session run failed: ${String(error)}`;
    this.port.emit({
      type: "session.status",
      runId: handle.runId,
      sessionId: this.descriptor.sessionId,
      status: "failed",
    });
    this.port.emit({
      type: "session.error",
      runId: handle.runId,
      sessionId: this.descriptor.sessionId,
      message,
    });
  }

  private async lastInboundPrompt(): Promise<string | undefined> {
    const stored = await this.store.listMessages(this.descriptor.sessionId);
    for (let index = stored.length - 1; index >= 0; index -= 1) {
      const entry = stored[index]!;
      if (
        entry.from.sessionId !== this.descriptor.sessionId &&
        (entry.type === "task" || entry.type === "message")
      ) {
        return entry.content;
      }
    }
    return undefined;
  }

  async restart(): Promise<void> {
    if (!this.descriptor.runId) {
      throw new ValidationError("Session has no run to restart");
    }
    if (this.descriptor.status !== "paused") {
      throw new ValidationError("Only paused sessions can be restarted");
    }
    const prompt = await this.lastInboundPrompt();
    if (prompt === undefined) {
      throw new ValidationError("Session has no saved input to restart");
    }
    const runId = this.descriptor.runId;
    this.descriptor.restartCount = (this.descriptor.restartCount ?? 0) + 1;
    delete this.descriptor.crashedOpId;
    this.childState = undefined;
    this.lastOutcome = undefined;
    await this.setStatus("running");
    await this.startRun(prompt, { runId });
  }

  private handleChildEvent(event: RunEvent): void {
    if (this.closing) {
      this.port.emit(event);
      return;
    }
    if (event.type === "run.started") void this.setStatus("running");
    if (
      event.type === "turn.started" &&
      this.descriptor.parentSessionId !== undefined &&
      this.port.policy.delivery !== "manual"
    ) {
      const parent = this.port.getSession(this.descriptor.parentSessionId);
      const progress = message(
        this.descriptor.sessionId,
        endpoint(this.descriptor.sessionId, this.agent.id, "agent"),
        endpoint(this.descriptor.parentSessionId, "parent", "agent"),
        "progress",
        `turn ${event.turn} started`,
      );
      if (parent && this.port.policy.delivery === "interrupt") {
        void parent.deliverUrgent(progress).catch((error: unknown) => {
          this.port.emit({
            type: "session.error",
            runId: parent.descriptor.runId ?? parent.descriptor.sessionId,
            sessionId: parent.descriptor.sessionId,
            message: error instanceof Error ? error.message : "Session urgent delivery failed",
          });
        });
      } else if (parent) {
        void parent.push(progress).catch((error: unknown) => {
          this.port.emit({
            type: "session.error",
            runId: parent.descriptor.runId ?? parent.descriptor.sessionId,
            sessionId: parent.descriptor.sessionId,
            message: error instanceof Error ? error.message : "Session mailbox delivery failed",
          });
        });
      } else {
        void this.push(progress);
      }
    }
    if (event.type === "run.waiting") {
      void this.setStatus("waiting");
      this.port.emit({
        type: "session.approval_required",
        runId: this.descriptor.runId ?? this.descriptor.sessionId,
        sessionId: this.descriptor.sessionId,
        pendingApprovals: event.pendingApprovals,
      });
    }
    if (event.type === "run.paused") void this.setStatus("paused");
    if (event.type === "run.completed") void this.setStatus("completed");
    if (event.type === "run.failed") {
      void this.setStatus("failed");
      this.port.emit({
        type: "session.error",
        runId: this.descriptor.runId ?? this.descriptor.sessionId,
        sessionId: this.descriptor.sessionId,
        message: event.message,
      });
    }
    if (event.type === "run.cancelled") void this.setStatus("cancelled");
    if (event.type === "run.handoff") void this.setStatus("completed");
    this.port.emit(event);
  }

  private async handleOutcome(outcome: RunOutcome): Promise<void> {
    this.childState = outcome.state;
    this.lastOutcome = outcome;
    this.descriptor.metrics = {
      inputTokens: outcome.counters.inputTokens,
      outputTokens: outcome.counters.outputTokens,
      totalTokens: outcome.counters.totalTokens,
      costUsd: outcome.counters.costUsd,
      durationMs: Date.now() - this.descriptor.createdAtMs,
      messages: this.messages.length,
    };
    this.descriptor.updatedAtMs = Date.now();
    await this.store.update(this.descriptor);
    await this.store.saveState(this.descriptor.sessionId, outcome.state);
    if (["completed", "failed", "cancelled"].includes(outcome.status.toLowerCase())) {
      await this.releaseReservation();
    }
    if (this.closing || this.descriptor.status === "closed") {
      return;
    }
    if (outcome.status === "Completed") {
      await this.push(
        message(
          this.descriptor.sessionId,
          endpoint(this.descriptor.sessionId, this.agent.id, "agent"),
          endpoint(this.descriptor.parentSessionId ?? "root", "parent", "agent"),
          "result",
          outcome.output,
          {
            metadata: {
              finishReason: outcome.finishReason,
              counters: outcome.counters as unknown as JsonObject,
            },
          },
        ),
      );
    } else if (outcome.status === "Failed") {
      await this.push(
        message(
          this.descriptor.sessionId,
          endpoint(this.descriptor.sessionId, this.agent.id, "agent"),
          endpoint(this.descriptor.parentSessionId ?? "root", "parent", "agent"),
          "error",
          outcome.error.message,
        ),
      );
    }
    const waiter = this.pending.shift();
    if (waiter) waiter(outcome);
    for (const completionWaiter of this.completionWaiters.splice(0)) {
      completionWaiter(outcome);
    }
  }

  async deliverUrgent(entry: AgentMessage): Promise<void> {
    if (this.child && !this.isTerminal()) {
      const result = await this.child.steer(entry.content);
      if (result.accepted) {
        await this.push(entry);
        return;
      }
    }
    await this.push(entry);
  }

  async send(entry: AgentMessage): Promise<void> {
    if (this.descriptor.status === "closed") {
      throw new ValidationError(`Session "${this.descriptor.sessionId}" is closed`);
    }
    const existing = await this.store.listMessages(this.descriptor.sessionId);
    if (entry.opId === undefined) {
      for (const item of existing) {
        const match = item.opId?.match(/:send:(\d+)$/);
        if (match) this.sendSeq = Math.max(this.sendSeq, Number(match[1]));
      }
      this.sendSeq += 1;
      entry.opId = `session:${this.descriptor.sessionId}:send:${this.sendSeq}`;
    }
    if (existing.some((stored) => stored.opId === entry.opId)) return;
    entry.sequence =
      entry.sequence ??
      existing.reduce((max, item) => Math.max(max, item.sequence ?? 0), 0) + 1;
    const bytes = Buffer.byteLength(entry.content, "utf8");
    if (bytes > this.port.policy.maxMessageBytes) {
      throw new ValidationError(`Session message exceeds ${this.port.policy.maxMessageBytes} bytes`);
    }
    await this.store.appendMessage(this.descriptor.sessionId, entry);
    this.port.emit({
      type: "session.message",
      runId: this.descriptor.runId ?? this.descriptor.sessionId,
      sessionId: this.descriptor.sessionId,
      message: entry,
    });
    if (this.child && !this.isTerminal()) {
      const result = await this.child.followUp(entry.content);
      if (result.accepted) return;
    }
    await this.startRun(entry.content);
  }

  async steer(text: string): Promise<void> {
    if (this.child && !this.isTerminal()) {
      const result = await this.child.steer(text);
      if (result.accepted) return;
    }
    await this.send(
      message(
        this.descriptor.sessionId,
        endpoint("parent", "parent", "agent"),
        endpoint(this.descriptor.sessionId, this.agent.id, "agent"),
        "message",
        text,
      ),
    );
  }

  async ask(question: string, timeoutMs = 30_000): Promise<AgentMessage> {
    const correlationId = crypto.randomUUID();
    const entry = message(
      this.descriptor.sessionId,
      endpoint("parent", "parent", "agent"),
      endpoint(this.descriptor.sessionId, this.agent.id, "agent"),
      "question",
      question,
      { correlationId },
    );
    await this.send(entry);
    const response = await this.wait({ for: "message", timeoutMs });
    if ("type" in response && response.correlationId === correlationId) return response as AgentMessage;
    return response as AgentMessage;
  }

  async answer(questionId: string, answer: string): Promise<void> {
    const resolve = this.questionAnswers.get(questionId);
    if (!resolve) throw new ValidationError(`No pending question ${questionId}`);
    this.questionAnswers.delete(questionId);
    resolve(answer);
  }

  async requestAnswer(
    question: string,
    fromSessionId: string,
    fromAgentId: string,
    timeoutMs = 60_000,
  ): Promise<string> {
    const questionId = crypto.randomUUID();
    await this.push(
      message(
        this.descriptor.sessionId,
        endpoint(fromSessionId, fromAgentId, "agent"),
        endpoint(this.descriptor.sessionId, this.agent.id, "agent"),
        "question",
        question,
        { correlationId: questionId },
      ),
    );
    return await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(
        () => {
          this.questionAnswers.delete(questionId);
          reject(new ValidationError("Parent question timed out"));
        },
        timeoutMs,
      );
      this.questionAnswers.set(questionId, (answer) => {
        clearTimeout(timer);
        resolve(answer);
      });
    });
  }

  async wait(options: WaitOptions = {}): Promise<AgentMessage | RunOutcome> {
    const timeoutMs = options.timeoutMs ?? 30_000;
    if (options.for === "completion") {
      if (this.lastOutcome) return this.lastOutcome;
      return await new Promise<RunOutcome>((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new ValidationError("Session completion wait timed out")),
          timeoutMs,
        );
        this.completionWaiters.push((value) => {
          clearTimeout(timer);
          if (!value) reject(new ValidationError("Session closed"));
          else resolve(value);
        });
      });
    }
    const immediate = this.messages.shift();
    if (immediate) return immediate;
    if (this.lastOutcome) return this.lastOutcome;
    return await new Promise<AgentMessage | RunOutcome>((resolve, reject) => {
      const timer = setTimeout(() => reject(new ValidationError("Session wait timed out")), timeoutMs);
      this.pending.push((value) => {
        clearTimeout(timer);
        if (value === undefined) reject(new ValidationError("Session closed"));
        else resolve(value as AgentMessage | RunOutcome);
      });
    });
  }

  async poll(): Promise<readonly AgentMessage[]> {
    return this.messages.splice(0, this.messages.length);
  }

  async resume(decision?: ApprovalDecision): Promise<void> {
    if (!this.childState) throw new ValidationError("Session has no saved state");
    const handle = startAgentRun({
      agent: this.agent,
      input: { runId: this.childState.runId },
      identity: this.identity,
      model: this.port.model,
      executionAdapter: this.port.executionAdapter,
      ...(this.port.memory ? { memory: this.port.memory } : {}),
      ...(this.port.managedMemory ? { managedMemory: this.port.managedMemory } : {}),
      ...(this.port.knowledge ? { knowledge: this.port.knowledge } : {}),
      ...(this.port.telemetry ? { telemetry: this.port.telemetry } : {}),
      ...(this.port.deps !== undefined ? { deps: this.port.deps } : {}),
      ...(this.descriptor.parentSessionId !== undefined
        ? { askParent: (question: string) => this.askParentForChild(question) }
        : {}),
      onEvent: (event) => this.handleChildEvent(event),
      resumeFromState: this.childState,
      ...(decision ? { approvalDecision: decision } : {}),
    });
    this.child = handle;
    this.lastOutcome = undefined;
    void handle.result
      .then((outcome) => this.handleOutcome(outcome))
      .catch((error: unknown) => this.handleRunFailure(error, handle));
  }

  async cancel(reason = "Session cancelled"): Promise<void> {
    this.child?.cancel(reason);
    await this.setStatus("cancelled");
    for (const waiter of this.pending.splice(0)) waiter(undefined);
  }

  private async releaseReservation(): Promise<void> {
    if (this.reservationReleased) return;
    this.reservationReleased = true;
    await this.port.releaseReservation(this.descriptor);
  }

  async close(): Promise<void> {
    this.closing = true;
    this.child?.cancel("Session closed");
    await this.setStatus("closed");
    await this.releaseReservation();
    await this.store.close(this.descriptor.sessionId);
    for (const waiter of this.pending.splice(0)) waiter(undefined);
  }

  async handoff(request: HandoffRequest): Promise<HandoffResult> {
    const result: HandoffResult = {
      handoffId: crypto.randomUUID(),
      from: endpoint(this.descriptor.sessionId, this.agent.id, "agent"),
      to: endpoint(request.fromSessionId, request.toAgentId, "agent"),
      context: request.context,
      ...(this.childState ? { state: this.childState } : {}),
      ...(this.childState ? { input: buildHandoffInput(this.childState, request.context) } : {}),
    };
    await this.port.handoff(request);
    return result;
  }

  async hydrate(): Promise<void> {
    const stored = await this.store.listMessages(this.descriptor.sessionId);
    this.messages.splice(0, this.messages.length, ...stored);
    this.childState = await this.store.loadState(this.descriptor.sessionId);
    if (!this.childState) return;
    const state = this.childState;
    if (this.descriptor.status === "completed") {
      this.lastOutcome = {
        status: "Completed",
        runId: state.runId,
        output: state.finalOutput ?? "",
        finishReason: state.finishReason ?? "stop",
        counters: state.counters,
        state,
      };
    } else if (this.descriptor.status === "failed") {
      this.lastOutcome = {
        status: "Failed",
        runId: state.runId,
        error: {
          code: state.error?.code ?? "RESTORED_FAILED",
          message: state.error?.message ?? "Restored failed run",
          retryable: false,
        },
        counters: state.counters,
        state,
      };
    } else if (this.descriptor.status === "cancelled") {
      this.lastOutcome = {
        status: "Cancelled",
        runId: state.runId,
        reason: "Restored cancelled run",
        counters: state.counters,
        state,
      };
    }
  }

  private isTerminal(): boolean {
    return ["completed", "failed", "cancelled", "closed"].includes(this.descriptor.status);
  }
}

export class LocalAgentSessionPort implements AgentSessionPort {
  readonly policy: typeof DEFAULT_POLICY;
  private readonly store: AgentSessionStore;
  private readonly opts: LocalAgentSessionPortOptions;
  private readonly sessions = new Map<string, LocalAgentSession>();
  private handoffCount = 0;
  private reservedTokens = 0;
  private readonly handoffHistory = new Map<string, string[]>();

  constructor(options: LocalAgentSessionPortOptions) {
    this.opts = options;
    this.policy = { ...DEFAULT_POLICY, ...(options.policy ?? {}) };
    this.store = options.store ?? new InMemoryAgentSessionStore();
  }

  emit(event: RunEvent): void {
    this.opts.onEvent?.(event);
  }

  getSession(sessionId: string): LocalAgentSession | undefined {
    return this.sessions.get(sessionId);
  }

  async releaseReservation(descriptor: AgentSessionDescriptor): Promise<void> {
    const reserved = descriptor.reservedTokens ?? 0;
    if (reserved <= 0) return;
    this.reservedTokens = Math.max(0, this.reservedTokens - reserved);
    descriptor.reservedTokens = 0;
    await this.store.update(descriptor);
    this.emit({
      type: "session.budget_released",
      runId: descriptor.runId ?? descriptor.sessionId,
      sessionId: descriptor.sessionId,
      tokens: reserved,
    });
  }

  get model(): ModelProviderPort { return this.opts.model; }
  get executionAdapter(): ExecutionAdapter { return this.opts.executionAdapter; }
  get memory(): MemoryPort | undefined { return this.opts.memory; }
  get managedMemory(): ManagedMemoryPort | undefined { return this.opts.managedMemory; }
  get knowledge(): KnowledgePort | undefined { return this.opts.knowledge; }
  get telemetry(): TelemetrySink | undefined { return this.opts.telemetry; }
  get deps(): unknown { return this.opts.deps; }

  async spawn(request: SpawnRequest): Promise<AgentSessionHandle> {
    const agent = request.agent ?? this.opts.agents?.[request.agentId];
    if (!agent) throw new ValidationError(`Unknown agent "${request.agentId}"`);
    if (
      request.identity?.tenantId !== undefined &&
      this.opts.identity.tenantId !== undefined &&
      request.identity.tenantId !== this.opts.identity.tenantId
    ) {
      throw new ValidationError("Cross-tenant session target is not allowed");
    }
    if (
      !this.policy.allowCrossPrincipal &&
      request.identity?.principalId !== undefined &&
      request.identity.principalId !== this.opts.identity.principalId
    ) {
      throw new ValidationError("Cross-principal session target is not allowed");
    }
    if (
      this.policy.allowedAgentIds &&
      !this.policy.allowedAgentIds.includes(request.agentId)
    ) {
      throw new ValidationError(`Agent "${request.agentId}" is not an allowed session target`);
    }
    const parent = request.parentSessionId ? await this.store.get(request.parentSessionId) : undefined;
    const depth = request.depth ?? (parent ? parent.depth + 1 : 0);
    if (depth > this.policy.maxDepth) {
      throw new SessionLimitError(`Session depth ${depth} exceeds maxDepth ${this.policy.maxDepth}`);
    }
    if (this.sessions.size >= this.policy.maxConcurrentSessions) {
      throw new SessionLimitError(
        `Concurrent session limit ${this.policy.maxConcurrentSessions} reached`,
      );
    }
    if (request.parentSessionId) {
      const siblings = await this.store.list({ parentSessionId: request.parentSessionId });
      const active = siblings.filter(
        (entry) => entry.status === "created" || entry.status === "running" || entry.status === "waiting" || entry.status === "paused",
      );
      if (active.length >= this.policy.maxFanOut) {
        throw new SessionLimitError(
          `Fan-out limit ${this.policy.maxFanOut} reached for parent ${request.parentSessionId}`,
        );
      }
    }
    const maxTotalTokens = this.opts.budget?.maxTotalTokens;
    const remainingTokens =
      maxTotalTokens === undefined
        ? undefined
        : Math.max(0, maxTotalTokens - this.reservedTokens);
    const reservation =
      remainingTokens === undefined
        ? this.policy.reserveCapTokens
        : Math.min(
            this.policy.reserveCapTokens,
            Math.max(1, Math.floor(remainingTokens * this.policy.reserveRatio)),
          );
    if (remainingTokens !== undefined && reservation > remainingTokens) {
      throw new SessionLimitError(
        `Session budget reservation ${reservation} exceeds remaining total token budget`,
      );
    }
    this.reservedTokens += reservation;
    const sessionId = request.requestId ?? crypto.randomUUID();
    const existingSession = await this.store.get(sessionId);
    if (existingSession) {
      return this.attach(sessionId);
    }
    const now = Date.now();
    const descriptor: AgentSessionDescriptor = {
      sessionId,
      rootSessionId: request.rootSessionId ?? parent?.rootSessionId ?? sessionId,
      ...(request.parentSessionId !== undefined
        ? { parentSessionId: request.parentSessionId }
        : {}),
      agentId: agent.id,
      ...(agent.version !== undefined ? { agentVersion: agent.version } : {}),
      mode: request.mode,
      status: "created",
      depth,
      spawnOpId: `session:${sessionId}:spawn`,
      closeOpId: `session:${sessionId}:close`,
      createdAtMs: now,
      updatedAtMs: now,
      reservedTokens: reservation,
      ...(request.metadata !== undefined ? { labels: request.metadata } : {}),
    };
    await this.store.create(descriptor);
    const context =
      request.context ??
      (request.mode === "task" ? { mode: "none" as const } : { mode: "summary" as const });
    const session = new LocalAgentSession({
      descriptor,
      port: this,
      store: this.store,
      agent,
      identity: narrowChildIdentity(
        request.identity ?? this.opts.identity,
        request.grants,
      ),
      context,
    });
    this.sessions.set(sessionId, session);
    // Task messages are sent immediately; session messages are queued for the
    // parent to send via the handle.
    if (request.mode === "task") {
      await session.send(request.task);
    } else {
      request.task.sequence = request.task.sequence ?? 1;
      await this.store.appendMessage(sessionId, request.task);
    }
    this.emit({
      type: "session.budget_reserved",
      runId: sessionId,
      sessionId,
      tokens: reservation,
    });
    this.emit({
      type: "session.spawned",
      runId: session.descriptor.runId ?? sessionId,
      rootSessionId: descriptor.rootSessionId,
      sessionId,
      ...(descriptor.parentSessionId !== undefined
        ? { parentSessionId: descriptor.parentSessionId }
        : {}),
      agentId: agent.id,
      mode: request.mode,
      depth,
    });
    return session;
  }

  async attach(sessionId: string): Promise<AgentSessionHandle> {
    const existing = this.sessions.get(sessionId);
    if (existing) return existing;
    const descriptor = await this.store.get(sessionId);
    if (!descriptor) throw new UnknownSessionError(`Unknown session "${sessionId}"`);
    const agent = this.opts.agents?.[descriptor.agentId];
    if (!agent) throw new ValidationError(`Unknown agent "${descriptor.agentId}"`);
    const session = new LocalAgentSession({
      descriptor,
      port: this,
      store: this.store,
      agent,
      identity: this.opts.identity,
      context: { mode: "summary" },
    });
    await session.hydrate();
    this.sessions.set(sessionId, session);
    return session;
  }

  async list(filter?: {
    rootSessionId?: string;
    parentSessionId?: string;
    status?: AgentSessionStatus;
  }): Promise<readonly AgentSessionDescriptor[]> {
    const sessions = await this.store.list(filter);
    return filter?.status
      ? sessions.filter((descriptor) => descriptor.status === filter.status)
      : sessions;
  }

  async handoff(request: HandoffRequest): Promise<HandoffResult> {
    if (
      this.policy.allowedAgentIds &&
      !this.policy.allowedAgentIds.includes(request.toAgentId)
    ) {
      throw new ValidationError(`Agent "${request.toAgentId}" is not an allowed handoff target`);
    }
    if (this.handoffCount >= this.policy.maxHandoffs) {
      throw new SessionLimitError(`Handoff limit ${this.policy.maxHandoffs} reached`);
    }
    const from = await this.store.get(request.fromSessionId);
    if (!from) throw new UnknownSessionError(`Unknown session "${request.fromSessionId}"`);
    const history = this.handoffHistory.get(request.fromSessionId) ?? [];
    if (history.includes(request.toAgentId)) {
      throw new HandoffLoopError(
        `Handoff loop detected: ${request.fromSessionId} already handed off to ${request.toAgentId}`,
      );
    }
    history.push(request.toAgentId);
    this.handoffHistory.set(request.fromSessionId, history);
    this.handoffCount += 1;
    const result: HandoffResult = {
      handoffId: crypto.randomUUID(),
      from: endpoint(from.sessionId, from.agentId, "agent"),
      to: endpoint(request.fromSessionId, request.toAgentId, "agent"),
      context: request.context,
    };
    this.emit({
      type: "session.handoff",
      runId: from.runId ?? from.sessionId,
      handoffId: result.handoffId,
      fromSessionId: from.sessionId,
      toAgentId: request.toAgentId,
      context: request.context,
    });
    return result;
  }

  async close(sessionId: string): Promise<void> {
    const children = await this.store.list({ parentSessionId: sessionId });
    for (const child of children) {
      if (child.status !== "closed" && child.status !== "completed" && child.status !== "failed" && child.status !== "cancelled") {
        await this.close(child.sessionId);
      }
    }
    const session = this.sessions.get(sessionId);
    const reserved = session?.descriptor.reservedTokens ?? 0;
    await session?.close();
    await this.store.close(sessionId);
    this.reservedTokens = Math.max(0, this.reservedTokens - reserved);
    this.emit({ type: "session.budget_released", runId: sessionId, sessionId, tokens: reserved });
  }

  async task(
    request: Omit<SpawnRequest, "mode">,
  ): Promise<{ handle: AgentSessionHandle; outcome: RunOutcome | undefined }> {
    const handle = await this.spawn({ ...request, mode: "task" });
    const outcome = (await handle.wait({ for: "completion" })) as RunOutcome;
    if (outcome.status === "Completed" || outcome.status === "Failed" || outcome.status === "Cancelled") {
      await handle.close();
    }
    return { handle, outcome };
  }
}

export function createLocalAgentSessionPort(
  options: LocalAgentSessionPortOptions,
): LocalAgentSessionPort {
  return new LocalAgentSessionPort(options);
}

export async function waitForSessions(
  handles: readonly AgentSessionHandle[],
  mode: "all" | "any",
  options: WaitOptions = {},
): Promise<Array<AgentMessage | RunOutcome>> {
  if (mode === "any") {
    return [await Promise.race(handles.map((handle) => handle.wait(options)))];
  }
  return await Promise.all(handles.map((handle) => handle.wait(options)));
}
