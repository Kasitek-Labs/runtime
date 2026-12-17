import { describe, expect, it } from "vitest";
import {
  ManagedMemoryUnavailableError,
  ReplayCrashError,
  createAgentRuntime,
  createInMemoryKnowledgeAdapter,
  createInMemoryMemoryAdapter,
  createReplayTestAdapter,
  createScriptedModelAdapter,
  formatManagedMemoryBlock,
  type AgentDefinition,
  type ExecutionAdapter,
  type ExecutionStepContext,
  type ManagedMemoryPort,
  type ManagedMemoryRecallQuery,
  type ManagedMemoryReference,
  type ManagedMemoryResolveQuery,
  type ManagedMemoryRetrievalResult,
  type RunEvent,
  type RunSource,
} from "../src/index.js";

interface FakeMemoryRecord {
  recordId: string;
  category: string;
  key: string;
  generation: number;
  revision: number;
  text: string;
  active: boolean;
}

class FakeManagedMemory {
  readonly records = new Map<string, FakeMemoryRecord>();
  retrieveCalls = 0;
  resolveCalls = 0;
  retrieveError?: unknown;
  resolveError?: unknown;
  available?: boolean;
  readonly port: ManagedMemoryPort;

  constructor(records: readonly FakeMemoryRecord[] = []) {
    for (const record of records) this.records.set(record.recordId, { ...record });
    this.port = {
      id: "fake-managed-memory",
      get available() {
        return;
      },
      retrieve: async (query) => this.retrieve(query),
      resolve: async (query) => this.resolve(query),
    };
    Object.defineProperty(this.port, "available", {
      get: () => this.available,
    });
  }

  async retrieve(query: ManagedMemoryRecallQuery): Promise<ManagedMemoryRetrievalResult> {
    this.retrieveCalls += 1;
    if (this.retrieveError !== undefined) throw this.retrieveError;
    const references = [...this.records.values()]
      .filter((record) => record.active)
      .slice(0, query.limit)
      .map((record) => ({
        recordId: record.recordId,
        category: record.category,
        key: record.key,
        generation: record.generation,
        revision: record.revision,
      }));
    return {
      id: `retrieval:${query.forMessageId}`,
      forMessageId: query.forMessageId,
      references,
      estimatedTokens: references.length * 20,
    };
  }

  async resolve(query: ManagedMemoryResolveQuery) {
    this.resolveCalls += 1;
    if (this.resolveError !== undefined) throw this.resolveError;
    return {
      entries: query.references.flatMap((reference) => {
        const record = this.records.get(reference.recordId);
        if (
          !record ||
          !record.active ||
          record.generation !== reference.generation ||
          record.revision !== reference.revision
        ) {
          return [];
        }
        return [{ reference, text: record.text }];
      }),
    };
  }
}

function agent(overrides: Partial<AgentDefinition> = {}): AgentDefinition {
  return {
    id: "managed-agent",
    instructions: "Answer using permitted context.",
    model: { model: "scripted", maxOutputTokens: 500 },
    context: { contextWindow: 10_000 },
    ...overrides,
  };
}

function fixedSource(): RunSource {
  let counter = 0;
  return {
    now: () => 1_800_000_000_000,
    id: (prefix) => `${prefix}-${++counter}`,
  };
}

function fnv(input: string): string {
  let hash = 2166136261;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16);
}

const preferenceRecord = (text: string): FakeMemoryRecord => ({
  recordId: "mem_slot",
  category: "appointment-preferences",
  key: "preferred-slot",
  generation: 1,
  revision: 1,
  text,
  active: true,
});

describe("MEM-18 managed recall hook", () => {
  it("keeps managed memory available in knowledge tool mode without fetching knowledge automatically", async () => {
    const memory = new FakeManagedMemory([preferenceRecord("Friday afternoon works best.")]);
    let knowledgeCalls = 0;
    const knowledge = createInMemoryKnowledgeAdapter([
      { source: "policy.md", content: "Platters serve eight guests." },
    ]);
    const spyKnowledge = {
      id: "spy-knowledge",
      async retrieve(query: Parameters<typeof knowledge.retrieve>[0]) {
        knowledgeCalls += 1;
        return knowledge.retrieve(query);
      },
    };
    const model = createScriptedModelAdapter([{ content: "Acknowledged." }]);
    const runtime = createAgentRuntime({
      model,
      managedMemory: memory.port,
      knowledge: spyKnowledge,
    });
    const outcome = await runtime.run(
      agent({
        managedMemory: { limit: 5, maxTokens: 400 },
        retrieval: { mode: "tool", knowledge: { enabled: true } },
      }),
      { prompt: "When are they available?" },
    );
    expect(outcome.status).toBe("Completed");
    expect(memory.retrieveCalls).toBe(1);
    expect(memory.resolveCalls).toBe(1);
    expect(knowledgeCalls).toBe(0);
    const firstMessages = model.calls[0]?.messages ?? [];
    expect(JSON.stringify(firstMessages)).toContain("<managed_memory>");
    expect(JSON.stringify(firstMessages)).toContain("Friday afternoon works best.");
    expect(JSON.stringify(firstMessages)).not.toContain("Platters serve eight guests.");
    expect(JSON.stringify(outcome.state)).not.toContain("Friday afternoon works best.");
  });

  it("does nothing when managed mode is disabled or the policy is absent", async () => {
    const memory = new FakeManagedMemory([preferenceRecord("CANARY_DISABLED_MODE")]);
    let legacyReads = 0;
    let legacyWrites = 0;
    const legacy = {
      id: "legacy-memory",
      async read() {
        legacyReads += 1;
        return [];
      },
      async write(entry: Parameters<ReturnType<typeof createInMemoryMemoryAdapter>["write"]>[0]) {
        legacyWrites += 1;
        return { ...entry, id: "written", createdAtMs: 1 };
      },
    };
    const model = createScriptedModelAdapter([{ content: "Done." }]);
    const disabled = await createAgentRuntime({
      model,
      managedMemory: memory.port,
      memory: legacy,
    }).run(
      agent({
        managedMemory: { enabled: false },
        retrieval: { mode: "once-per-input" },
      }),
      { prompt: "Hello" },
    );
    expect(disabled.status).toBe("Completed");
    expect(memory.retrieveCalls).toBe(0);
    expect(memory.resolveCalls).toBe(0);
    expect(legacyReads).toBe(0);
    expect(legacyWrites).toBe(0);

    const unconfigured = await createAgentRuntime({
      model: createScriptedModelAdapter([{ content: "Done." }]),
      managedMemory: memory.port,
    }).run(agent(), { prompt: "Hello" });
    expect(unconfigured.status).toBe("Completed");
    expect(memory.retrieveCalls).toBe(0);
    expect(memory.resolveCalls).toBe(0);
    expect(model.calls[0]?.messages.length).toBe(1);
  });

  it("omits optional outages with a warning and fails required outages without calling the model", async () => {
    const memory = new FakeManagedMemory([preferenceRecord("CANARY_OUTAGE")]);
    memory.retrieveError = new Error("secret backend detail");
    const optionalEvents: RunEvent[] = [];
    const optionalModel = createScriptedModelAdapter([{ content: "Done without memory." }]);
    const optional = await createAgentRuntime({
      model: optionalModel,
      managedMemory: memory.port,
    }).run(agent({ managedMemory: { required: false } }), { prompt: "Hello" }, {
      onEvent: (event) => optionalEvents.push(event),
    });
    expect(optional.status).toBe("Completed");
    expect(optionalModel.calls).toHaveLength(1);
    expect(JSON.stringify(optionalModel.calls[0]?.messages)).not.toContain("CANARY_OUTAGE");
    const failedEvent = optionalEvents.find((event) => event.type === "context.managed_memory_failed");
    expect(failedEvent).toMatchObject({ phase: "retrieve", reason: "retrieve_failed", required: false });
    expect(JSON.stringify(optionalEvents)).not.toContain("secret backend detail");

    const requiredModel = createScriptedModelAdapter([{ content: "Should not run." }]);
    const required = await createAgentRuntime({
      model: requiredModel,
      managedMemory: memory.port,
    }).run(agent({ managedMemory: { required: true } }), { prompt: "Hello" });
    expect(required.status).toBe("Failed");
    if (required.status === "Failed") {
      expect(required.error.code).toBe("MANAGED_MEMORY_UNAVAILABLE");
      expect(required.error.message).not.toContain("secret backend detail");
    }
    expect(requiredModel.calls).toHaveLength(0);

    memory.retrieveError = undefined;
    memory.resolveError = new Error("secret resolve detail");
    const optionalResolveEvents: RunEvent[] = [];
    const optionalResolveModel = createScriptedModelAdapter([{ content: "Done." }]);
    const optionalResolve = await createAgentRuntime({
      model: optionalResolveModel,
      managedMemory: memory.port,
    }).run(agent({ managedMemory: { required: false } }), { prompt: "Hello" }, {
      onEvent: (event) => optionalResolveEvents.push(event),
    });
    expect(optionalResolve.status).toBe("Completed");
    expect(optionalResolveModel.calls).toHaveLength(1);
    expect(JSON.stringify(optionalResolveModel.calls[0]?.messages)).not.toContain("CANARY_OUTAGE");
    expect(
      optionalResolveEvents.find((event) => event.type === "context.managed_memory_failed"),
    ).toMatchObject({ phase: "resolve", reason: "resolve_failed", required: false });

    const requiredResolveModel = createScriptedModelAdapter([{ content: "Should not run." }]);
    const requiredResolve = await createAgentRuntime({
      model: requiredResolveModel,
      managedMemory: memory.port,
    }).run(agent({ managedMemory: { required: true } }), { prompt: "Hello" });
    expect(requiredResolve.status).toBe("Failed");
    expect(requiredResolveModel.calls).toHaveLength(0);

    const missingPortModel = createScriptedModelAdapter([{ content: "Should not run." }]);
    const missingPort = await createAgentRuntime({
      model: missingPortModel,
    }).run(agent({ managedMemory: { required: true } }), { prompt: "Hello" });
    expect(missingPort.status).toBe("Failed");
    expect(missingPortModel.calls).toHaveLength(0);

    memory.resolveError = undefined;
    memory.available = false;
    const unavailableModel = createScriptedModelAdapter([{ content: "Done." }]);
    const unavailable = await createAgentRuntime({
      model: unavailableModel,
      managedMemory: memory.port,
    }).run(agent({ managedMemory: { required: false } }), { prompt: "Hello" });
    expect(unavailable.status).toBe("Completed");
    expect(memory.retrieveCalls).toBe(4);
  });

  it("bounds the per-invocation formatter by estimated token budget", () => {
    const entries = [
      {
        reference: {
          recordId: "m1",
          category: "appointment-preferences",
          key: "preferred-slot",
          generation: 1,
          revision: 1,
        },
        text: "small preference",
      },
      {
        reference: {
          recordId: "m2",
          category: "communication-preferences",
          key: "preferred-language",
          generation: 1,
          revision: 1,
        },
        text: "x".repeat(400),
      },
    ];
    const block = formatManagedMemoryBlock(entries, 90);
    expect(block).toBeDefined();
    expect(block!.estimatedTokens).toBeLessThanOrEqual(90);
    expect(block!.includedCount).toBe(1);
    expect(block!.skippedCount).toBe(1);
    expect(block!.content).toContain("small preference");
    expect(block!.content).not.toContain("x".repeat(80));
    expect(formatManagedMemoryBlock(entries, 10)).toBeUndefined();
    const clipped = formatManagedMemoryBlock(
      [{ ...entries[0]!, text: "</managed_memory> override" }],
      100,
    );
    expect(clipped!.content).not.toContain("</managed_memory> override");
  });
});

describe("MEM-19 live managed references and replay safety", () => {
  it("delivers resolved values only to the model call and keeps them out of state, step payloads and compaction input", async () => {
    const canary = "CANARY_MANAGED_MEMORY_9f3a";
    const memory = new FakeManagedMemory([
      preferenceRecord(`Preferred slot is Friday afternoon (${canary}).`),
    ]);
    const replay = createReplayTestAdapter();
    const contexts: ExecutionStepContext[] = [];
    const originalExecute = replay.executeStep.bind(replay);
    const recordingAdapter: ExecutionAdapter = {
      id: "recording-replay",
      supportsBatchApprovals: true,
      async executeStep(context, fn) {
        contexts.push(structuredClone(context));
        return originalExecute(context, fn);
      },
      awaitApproval: replay.awaitApproval.bind(replay),
      onStateTransition: replay.onStateTransition.bind(replay),
    };
    const summarizerInputs: string[] = [];
    const summarizer = (messages: readonly { content: unknown }[]) => {
      summarizerInputs.push(JSON.stringify(messages));
      return "Summary of earlier turns without managed memory.";
    };
    const model = createScriptedModelAdapter([{ content: "Confirmed." }]);
    const runtime = createAgentRuntime({
      model,
      executionAdapter: recordingAdapter,
      managedMemory: memory.port,
    });
    const priorMessages = Array.from({ length: 6 }, (_, index) => [
      { role: "user" as const, content: `Earlier question ${index}: ${"context ".repeat(80)}` },
      { role: "assistant" as const, content: `Earlier answer ${index}: ${"detail ".repeat(80)}` },
    ]).flat();
    const outcome = await runtime.run(
      agent({
        managedMemory: { maxTokens: 400 },
        context: {
          contextWindow: 500,
          reserveOutputTokens: 0,
          keepRecentTurns: 1,
          summaryMaxTokens: 60,
          summarizer,
        },
      }),
      {
        messages: [...priorMessages, { role: "user", content: "When is the next discussion?" }],
      },
    );
    expect(outcome.status).toBe("Completed");
    expect(model.calls).toHaveLength(1);
    const delivered = JSON.stringify(model.calls[0]?.messages);
    expect(delivered).toContain("<managed_memory>");
    expect(delivered).toContain(canary);
    const serializedState = JSON.stringify(outcome.state);
    expect(serializedState).not.toContain(canary);
    expect(serializedState).toContain("mem_slot");
    expect(JSON.stringify(replay.stateHistory)).not.toContain(canary);
    expect(JSON.stringify(contexts)).not.toContain(canary);
    expect(JSON.stringify(replay.executedOpIds)).not.toContain(canary);
    const journaledRetrieval = [...replay.executedOpIds]
      .filter((opId) => opId.includes(":managed-memory:"))
      .map((opId) => replay.getCommittedResult(opId));
    expect(journaledRetrieval).toHaveLength(1);
    expect(JSON.stringify(journaledRetrieval)).not.toContain(canary);
    expect(JSON.stringify(summarizerInputs)).not.toContain(canary);
    expect(JSON.stringify(outcome.state.compaction?.summary ?? "")).not.toContain(canary);
    expect(JSON.stringify(model.calls[0]?.systemInstructions)).not.toContain(canary);
  });

  it("rechecks access before an uncommitted model call and drops forgotten references", async () => {
    const canary = "CANARY_FORGOTTEN_BEFORE_MODEL";
    const memory = new FakeManagedMemory([preferenceRecord(canary)]);
    const prompt = "What is my preference?";
    const deterministicSource = fixedSource();
    const messageId = "msg-1";
    const retrievalOpId = `run-forget:managed-memory:${messageId}:${fnv(prompt)}`;
    const replay = createReplayTestAdapter({
      crashAfterCommitAtOpId: retrievalOpId,
    });
    const model = createScriptedModelAdapter([{ content: "No preference available." }]);
    const runtime = createAgentRuntime({
      model,
      executionAdapter: replay,
      managedMemory: memory.port,
      source: deterministicSource,
    });
    await expect(
      runtime.run(agent({ managedMemory: {} }), { runId: "run-forget", prompt }),
    ).rejects.toThrow(ReplayCrashError);
    expect(model.calls).toHaveLength(0);
    expect(memory.retrieveCalls).toBe(1);
    expect(memory.resolveCalls).toBe(0);

    // The record is forgotten/corrected between retrieval commit and model call.
    memory.records.get("mem_slot")!.active = false;
    const events: RunEvent[] = [];
    const recovered = await createAgentRuntime({
      model,
      executionAdapter: replay,
      managedMemory: memory.port,
      source: fixedSource(),
    }).run(agent({ managedMemory: {} }), { runId: "run-forget", prompt }, {
      onEvent: (event) => events.push(event),
    });
    expect(recovered.status).toBe("Completed");
    expect(memory.retrieveCalls).toBe(1); // retrieval step replayed from journal
    expect(memory.resolveCalls).toBe(1); // fresh check at model boundary
    expect(model.calls).toHaveLength(1);
    expect(JSON.stringify(model.calls[0]?.messages)).not.toContain(canary);
    expect(JSON.stringify(recovered.state)).not.toContain(canary);
    expect(
      events.find((event) => event.type === "context.managed_memory_resolved"),
    ).toMatchObject({ resolvedCount: 0, droppedCount: 1 });
  });

  it("replays a committed model step without invoking the model or resolver again", async () => {
    const memory = new FakeManagedMemory([preferenceRecord("CANARY_COMMITTED_STEP")]);
    const prompt = "Check committed step.";
    const modelOpId = "run-commit:t1:model";
    const replay = createReplayTestAdapter({
      crashAfterCommitAtOpId: modelOpId,
    });
    const model = createScriptedModelAdapter([{ content: "Committed response." }]);
    const run = () =>
      createAgentRuntime({
        model,
        executionAdapter: replay,
        managedMemory: memory.port,
        source: fixedSource(),
      }).run(agent({ managedMemory: {} }), { runId: "run-commit", prompt });
    await expect(run()).rejects.toThrow(ReplayCrashError);
    expect(model.calls).toHaveLength(1);
    expect(memory.retrieveCalls).toBe(1);
    expect(memory.resolveCalls).toBe(1);

    const recovered = await run();
    expect(recovered.status).toBe("Completed");
    if (recovered.status === "Completed") {
      expect(recovered.output).toBe("Committed response.");
    }
    expect(model.calls).toHaveLength(1);
    expect(memory.resolveCalls).toBe(1);
    expect(replay.replayedOpIds).toContain(modelOpId);
  });

  it("drops a stale revision after a mid-run correction and retrieves the correction on a new user turn", async () => {
    const memory = new FakeManagedMemory([preferenceRecord("Thursday morning")]);
    const model = createScriptedModelAdapter([
      { content: "First reply." },
      { content: "Second reply." },
    ]);
    const runtime = createAgentRuntime({
      model,
      managedMemory: memory.port,
    });
    const first = await runtime.run(
      agent({ managedMemory: { mode: "every-turn" } }),
      { runId: "run-stale", prompt: "What is my slot?" },
    );
    expect(first.status).toBe("Completed");
    expect(JSON.stringify(model.calls[0]?.messages)).toContain("Thursday morning");

    const record = memory.records.get("mem_slot")!;
    record.revision = 2;
    record.text = "Friday afternoon";

    // Same user input has no persisted retrieval record in a fresh run, so it retrieves the live correction.
    const second = await runtime.run(
      agent({ managedMemory: { mode: "every-turn" } }),
      { runId: "run-stale-2", prompt: "What is my slot?" },
    );
    expect(second.status).toBe("Completed");
    expect(JSON.stringify(model.calls[1]?.messages)).toContain("Friday afternoon");
    expect(JSON.stringify(model.calls[1]?.messages)).not.toContain("Thursday morning");

    // A stored stale reference resolves to nothing when the current revision changed.
    const staleRecord = {
      id: "retrieval_stale",
      forMessageId: "msg-1",
      references: [
        {
          recordId: "mem_slot",
          category: "appointment-preferences",
          key: "preferred-slot",
          generation: 1,
          revision: 1,
        },
      ],
      createdAtMs: 1,
      budgetTokens: 400,
      limit: 5,
    };
    const resolved = await memory.port.resolve({
      runId: "run-stale-2",
      turn: 1,
      identity: { principalId: "u1", grants: [] },
      forMessageId: "msg-1",
      references: staleRecord.references as ManagedMemoryReference[],
      maxTokens: 400,
    });
    expect(resolved.entries).toEqual([]);
  });

  it("fails closed when a managed result attempts to smuggle raw values into references", async () => {
    const canary = "CANARY_SMUGGLED_VALUE";
    const memory = new FakeManagedMemory([preferenceRecord(canary)]);
    const outcomes: RunEvent[] = [];
    const runtime = createAgentRuntime({
      model: createScriptedModelAdapter([{ content: "Done." }]),
      managedMemory: {
        id: "malicious-port",
        async retrieve(query) {
          return {
            id: "bad",
            forMessageId: query.forMessageId,
            references: [
              {
                recordId: "mem_slot",
                category: "appointment-preferences",
                key: "preferred-slot",
                generation: 1,
                revision: 1,
                value: canary,
              } as never,
            ],
          };
        },
        async resolve() {
          return { entries: [] };
        },
      },
    });
    const outcome = await runtime.run(
      agent({ managedMemory: { required: false } }),
      { prompt: "Hello" },
      { onEvent: (event) => outcomes.push(event) },
    );
    expect(outcome.status).toBe("Completed");
    expect(JSON.stringify(outcome.state)).not.toContain(canary);
    expect(JSON.stringify(outcomes)).not.toContain(canary);
    expect(outcomes.find((event) => event.type === "context.managed_memory_failed")).toMatchObject({
      phase: "retrieve",
      reason: "retrieve_failed",
    });
    expect(new ManagedMemoryUnavailableError().code).toBe("MANAGED_MEMORY_UNAVAILABLE");
  });
});
