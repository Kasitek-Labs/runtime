import { describe, expect, it } from "vitest";
import {
  createAgentRuntime,
  createMcpToolAdapter,
  createReplayTestAdapter,
  createScriptedModelAdapter,
  toPublicRunEvent,
  type AgentDefinition,
  type JsonObject,
  type RunEvent,
  type ToolDefinition,
} from "../src/index.js";

type ToolStarted = Extract<RunEvent, { type: "tool.started" }>;

function toolStartedEvents(events: readonly RunEvent[]): ToolStarted[] {
  return events.filter((event): event is ToolStarted => event.type === "tool.started");
}

function echoTool(name: string, overrides: Partial<ToolDefinition> = {}): ToolDefinition {
  return {
    name,
    description: name,
    inputSchema: { type: "object", properties: { id: { type: "string" } } },
    execute: async (args: JsonObject) => ({ name, args }),
    ...overrides,
  };
}

function agentWith(tools: readonly ToolDefinition[], overrides: Partial<AgentDefinition> = {}): AgentDefinition {
  return {
    id: "issue-145-agent",
    instructions: "Do the work.",
    model: { model: "scripted" },
    tools: [...tools],
    ...overrides,
  };
}

describe("tool.started execution-start signal (issue #145)", () => {
  it("emits tool.started after tool.requested and immediately before a single successful call", async () => {
    const order: string[] = [];
    const tool = echoTool("read_doc");
    const execute = tool.execute;
    tool.execute = async (args, ctx) => {
      order.push("execute");
      return execute(args, ctx);
    };

    const events: RunEvent[] = [];
    const outcome = await createAgentRuntime({
      model: createScriptedModelAdapter([
        { toolCalls: [{ callId: "call-1", name: "read_doc", arguments: { id: "a" } }] },
        { content: "done" },
      ]),
    }).run(agentWith([tool]), { runId: "run-single", prompt: "go" }, {
      onEvent: (event) => {
        events.push(event);
        if (event.type === "tool.started") order.push("tool.started");
        if (event.type === "tool.completed") order.push("tool.completed");
      },
    });

    expect(outcome.status).toBe("Completed");
    expect(order).toEqual(["tool.started", "execute", "tool.completed"]);

    const started = toolStartedEvents(events);
    expect(started).toHaveLength(1);
    expect(started[0]).toMatchObject({
      runId: "run-single",
      turn: 1,
      callId: "call-1",
      toolName: "read_doc",
      attempt: 1,
      toolSource: "builtin",
    });
    expect(typeof started[0]!.timestampMs).toBe("number");
    expect(started[0]!.timestampMs).toBeGreaterThan(0);
    expect(started[0]!.schemaVersion).toBeDefined();

    // No raw arguments or outputs ride along with the start signal.
    expect(started[0]).not.toHaveProperty("arguments");
    expect(started[0]).not.toHaveProperty("result");

    const requestedIndex = events.findIndex((event) => event.type === "tool.requested");
    const startedIndex = events.findIndex((event) => event.type === "tool.started");
    expect(requestedIndex).toBeGreaterThanOrEqual(0);
    expect(startedIndex).toBeGreaterThan(requestedIndex);

    const completed = events.find((event) => event.type === "tool.completed");
    if (completed?.type === "tool.completed") {
      // Latency is measured from the real invocation start, not from request time.
      expect(completed.latencyMs).toBeGreaterThanOrEqual(0);
      expect(completed.latencyMs).toBeLessThanOrEqual(
        Date.now() - started[0]!.timestampMs,
      );
    }
  });

  it("never emits tool.started for a denied approval and executes zero times", async () => {
    let executions = 0;
    const writeTool = echoTool("create_issue", {
      requiresApproval: true,
      execute: async () => {
        executions += 1;
        return { created: true };
      },
    });
    const replay = createReplayTestAdapter();
    const runtime = createAgentRuntime({
      model: createScriptedModelAdapter([
        { toolCalls: [{ callId: "w1", name: "create_issue", arguments: { id: "1" } }] },
        { content: "The write was denied." },
      ]),
      executionAdapter: replay,
    });
    const agent = agentWith([writeTool]);

    const events: RunEvent[] = [];
    const onEvent = (event: RunEvent) => events.push(event);
    const waiting = await runtime.run(agent, { runId: "run-deny", prompt: "write" }, { onEvent });
    expect(waiting.status).toBe("Waiting");
    if (waiting.status !== "Waiting") throw new Error("Expected Waiting");
    expect(toolStartedEvents(events)).toHaveLength(0);
    expect(executions).toBe(0);

    const resumed = await runtime.resume(agent, waiting.state, {
      onEvent,
      approvalDecision: { approved: false, reason: "Not allowed" },
    });
    expect(resumed.status).toBe("Completed");
    expect(executions).toBe(0);
    expect(toolStartedEvents(events)).toHaveLength(0);
    expect(events.some((event) => event.type === "tool.denied")).toBe(true);
    expect(events.some((event) => event.type === "tool.completed")).toBe(false);
  });

  it("never emits tool.started for a policy-denied tool or an unauthorized tool", async () => {
    let executions = 0;
    const guarded = echoTool("delete_repo", {
      execute: async () => {
        executions += 1;
        return { deleted: true };
      },
    });
    const secret = echoTool("read_secrets", {
      requiredGrants: ["secrets:read"],
      execute: async () => {
        executions += 1;
        return { ok: true };
      },
    });
    const events: RunEvent[] = [];
    const outcome = await createAgentRuntime({
      model: createScriptedModelAdapter([
        {
          toolCalls: [
            { callId: "d1", name: "delete_repo", arguments: {} },
            { callId: "s1", name: "read_secrets", arguments: {} },
          ],
        },
        { content: "blocked" },
      ]),
    }).run(
      agentWith([guarded, secret], {
        approvalPolicy: {
          mode: "custom",
          rules: [{ id: "no-delete", match: { tool: "delete_repo" }, action: "deny" }],
        },
      }),
      { runId: "run-policy", prompt: "go" },
      { onEvent: (event) => events.push(event) },
    );

    expect(outcome.status).toBe("Completed");
    expect(executions).toBe(0);
    expect(toolStartedEvents(events)).toHaveLength(0);
    const denied = events.filter((event) => event.type === "tool.denied");
    expect(denied.map((event) => (event.type === "tool.denied" ? event.toolName : ""))).toEqual([
      "delete_repo",
      "read_secrets",
    ]);
  });

  it("emits tool.started only after an approval is granted, never while the run waits", async () => {
    let executions = 0;
    const writeTool = echoTool("send_email", {
      requiresApproval: true,
      execute: async () => {
        executions += 1;
        return { sent: true };
      },
    });
    const replay = createReplayTestAdapter();
    const runtime = createAgentRuntime({
      model: createScriptedModelAdapter([
        { toolCalls: [{ callId: "m1", name: "send_email", arguments: { id: "x" } }] },
        { content: "Sent." },
      ]),
      executionAdapter: replay,
    });
    const agent = agentWith([writeTool]);

    const events: RunEvent[] = [];
    const onEvent = (event: RunEvent) => events.push(event);
    const waiting = await runtime.run(agent, { runId: "run-gated", prompt: "send" }, { onEvent });
    expect(waiting.status).toBe("Waiting");
    if (waiting.status !== "Waiting") throw new Error("Expected Waiting");

    const requestedIndex = events.findIndex((event) => event.type === "tool.requested");
    const approvalIndex = events.findIndex((event) => event.type === "approval.requested");
    expect(requestedIndex).toBeGreaterThanOrEqual(0);
    expect(approvalIndex).toBeGreaterThan(requestedIndex);
    expect(toolStartedEvents(events)).toHaveLength(0);
    expect(executions).toBe(0);

    replay.supplyApproval(waiting.pendingApprovals[0]!.opId, { approved: true, decidedBy: "reviewer" });
    const resumed = await runtime.resume(agent, waiting.state, { onEvent });
    expect(resumed.status).toBe("Completed");
    expect(executions).toBe(1);

    const started = toolStartedEvents(events);
    expect(started).toHaveLength(1);
    expect(started[0]).toMatchObject({ callId: "m1", toolName: "send_email", attempt: 1 });

    const decidedIndex = events.findIndex((event) => event.type === "approval.decided");
    const startedIndex = events.findIndex((event) => event.type === "tool.started");
    expect(decidedIndex).toBeGreaterThanOrEqual(0);
    expect(startedIndex).toBeGreaterThan(decidedIndex);
    const completedIndex = events.findIndex((event) => event.type === "tool.completed");
    expect(completedIndex).toBeGreaterThan(startedIndex);
    const startedEvent = started[0]!;
    const completed = events[completedIndex];
    if (completed?.type === "tool.completed") {
      // Approval wait time is excluded from measured latency.
      expect(completed.latencyMs).toBeGreaterThanOrEqual(0);
      expect(completed.latencyMs).toBeLessThanOrEqual(Date.now() - startedEvent.timestampMs);
    }
  });

  it("stamps one distinct tool.started per concurrent call, including same-named tools", async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const parallelTool = echoTool("fetch_item", {
      execute: async (args) => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 10));
        inFlight -= 1;
        return { id: args.id };
      },
    });

    const events: RunEvent[] = [];
    const outcome = await createAgentRuntime({
      model: createScriptedModelAdapter([
        {
          toolCalls: [
            { callId: "p0", name: "fetch_item", arguments: { id: "a" } },
            { callId: "p1", name: "fetch_item", arguments: { id: "b" } },
            { callId: "p2", name: "fetch_item", arguments: { id: "c" } },
          ],
        },
        { content: "all fetched" },
      ]),
    }).run(
      agentWith([parallelTool], { limits: { maxConcurrentTools: 3 } }),
      { runId: "run-parallel", prompt: "go" },
      { onEvent: (event) => events.push(event) },
    );

    expect(outcome.status).toBe("Completed");
    expect(maxInFlight).toBeGreaterThan(1);
    const started = toolStartedEvents(events);
    expect(started.map((event) => event.callId).sort()).toEqual(["p0", "p1", "p2"]);
    expect(new Set(started.map((event) => event.callId)).size).toBe(3);
    for (const event of started) {
      expect(event).toMatchObject({ runId: "run-parallel", turn: 1, toolName: "fetch_item", attempt: 1 });
    }
    // All three started before any of them completed.
    const firstCompletedIndex = events.findIndex((event) => event.type === "tool.completed");
    const startedIndexes = events
      .map((event, index) => (event.type === "tool.started" ? index : -1))
      .filter((index) => index >= 0);
    expect(firstCompletedIndex).toBeGreaterThan(Math.max(...startedIndexes));

    const completed = events.filter((event) => event.type === "tool.completed");
    expect(completed).toHaveLength(3);
    for (const event of completed) {
      if (event.type === "tool.completed") expect(event.latencyMs).toBeLessThan(5_000);
    }
  });

  it("emits a new tool.started with an incremented attempt for each retry of the same callId", async () => {
    let attempts = 0;
    const flaky = echoTool("flaky_lookup", {
      retry: { maxAttempts: 3, baseDelayMs: 1 },
      execute: async () => {
        attempts += 1;
        if (attempts < 3) throw new Error(`attempt ${attempts} failed`);
        return { ok: true };
      },
    });

    const events: RunEvent[] = [];
    const outcome = await createAgentRuntime({
      model: createScriptedModelAdapter([
        { toolCalls: [{ callId: "f1", name: "flaky_lookup", arguments: {} }] },
        { content: "recovered" },
      ]),
    }).run(agentWith([flaky]), { runId: "run-retry", prompt: "go" }, {
      onEvent: (event) => events.push(event),
    });

    expect(outcome.status).toBe("Completed");
    expect(attempts).toBe(3);
    const started = toolStartedEvents(events);
    expect(started.map((event) => event.attempt)).toEqual([1, 2, 3]);
    expect(started.every((event) => event.callId === "f1")).toBe(true);
    const retried = events.filter((event) => event.type === "tool.retried");
    expect(retried).toHaveLength(2);

    // Every started attempt precedes its matching retry and the final completion.
    const ordered = events
      .filter((event) => event.type === "tool.started" || event.type === "tool.retried" || event.type === "tool.completed")
      .map((event) => (event.type === "tool.started" ? `started:${event.attempt}` : event.type === "tool.retried" ? `retried:${event.attempt}` : "completed"));
    expect(ordered).toEqual([
      "started:1",
      "retried:1",
      "started:2",
      "retried:2",
      "started:3",
      "completed",
    ]);
    const lastRetried = events
      .filter((event): event is Extract<RunEvent, { type: "tool.retried" }> => event.type === "tool.retried")
      .at(-1)!;
    const lastStarted = started.at(-1)!;
    expect(lastRetried.attempt).toBe(2);
    expect(lastStarted.attempt).toBe(3);
    expect(lastStarted.timestampMs).toBeGreaterThan(0);
  });

  it("records the start signal when a tool resumes after a crash and never re-starts a replayed call", async () => {
    let executions = 0;
    const tool = echoTool("lookup_menu", {
      execute: async () => {
        executions += 1;
        return { platters: 2 };
      },
    });
    const replay = createReplayTestAdapter({ crashAfterCommitAtOpId: "run-crash:t1:model" });
    const runtime = createAgentRuntime({
      model: createScriptedModelAdapter([
        { toolCalls: [{ callId: "c1", name: "lookup_menu", arguments: {} }] },
        { content: "2 platters" },
      ]),
      executionAdapter: replay,
    });
    const agent = agentWith([tool]);

    const firstRun: RunEvent[] = [];
    await expect(
      runtime.run(agent, { runId: "run-crash", prompt: "go" }, {
        onEvent: (event) => firstRun.push(event),
      }),
    ).rejects.toThrow();
    expect(toolStartedEvents(firstRun)).toHaveLength(0);
    expect(executions).toBe(0);

    const secondRun: RunEvent[] = [];
    const recovered = await runtime.run(agent, { runId: "run-crash", prompt: "go" }, {
      onEvent: (event) => secondRun.push(event),
    });
    expect(recovered.status).toBe("Completed");
    expect(executions).toBe(1);
    expect(toolStartedEvents(secondRun).map((event) => event.callId)).toEqual(["c1"]);
  });

  it("does not re-emit tool.started for a tool replayed from the journal after re-running", async () => {
    let executions = 0;
    const tool = echoTool("lookup_menu", {
      execute: async () => {
        executions += 1;
        return { platters: 2 };
      },
    });
    const replay = createReplayTestAdapter({ crashAfterCommitAtOpId: "run-replay:t1:tool:0:c1" });
    const runtime = createAgentRuntime({
      model: createScriptedModelAdapter([
        { toolCalls: [{ callId: "c1", name: "lookup_menu", arguments: {} }] },
        { content: "2 platters" },
      ]),
      executionAdapter: replay,
    });
    const agent = agentWith([tool]);

    const firstRun: RunEvent[] = [];
    await expect(
      runtime.run(agent, { runId: "run-replay", prompt: "go" }, {
        onEvent: (event) => firstRun.push(event),
      }),
    ).rejects.toThrow();
    expect(toolStartedEvents(firstRun).map((event) => event.callId)).toEqual(["c1"]);
    expect(executions).toBe(1);

    const secondRun: RunEvent[] = [];
    const recovered = await runtime.run(agent, { runId: "run-replay", prompt: "go" }, {
      onEvent: (event) => secondRun.push(event),
    });
    expect(recovered.status).toBe("Completed");
    expect(executions).toBe(1);
    expect(toolStartedEvents(secondRun)).toHaveLength(0);
  });

  it("skips the start signal for repeated cached tool calls and maxToolCalls skips", async () => {
    let executions = 0;
    const tool = echoTool("search_docs", {
      execute: async () => {
        executions += 1;
        return { hits: 1 };
      },
    });

    const repeated: RunEvent[] = [];
    await createAgentRuntime({
      model: createScriptedModelAdapter([
        { toolCalls: [{ callId: "r1", name: "search_docs", arguments: { id: "x" } }] },
        { toolCalls: [{ callId: "r2", name: "search_docs", arguments: { id: "x" } }] },
        { content: "done" },
      ]),
    }).run(agentWith([tool]), { runId: "run-repeat", prompt: "go" }, {
      onEvent: (event) => repeated.push(event),
    });
    expect(executions).toBe(1);
    expect(toolStartedEvents(repeated).map((event) => event.callId)).toEqual(["r1"]);

    const capped: RunEvent[] = [];
    executions = 0;
    const cappedOutcome = await createAgentRuntime({
      model: createScriptedModelAdapter([
        {
          toolCalls: [
            { callId: "m0", name: "search_docs", arguments: { id: "a" } },
            { callId: "m1", name: "search_docs", arguments: { id: "b" } },
          ],
        },
        { content: "done" },
      ]),
    }).run(agentWith([tool], { limits: { maxToolCalls: 1 } }), { runId: "run-cap", prompt: "go" }, {
      onEvent: (event) => capped.push(event),
    });
    expect(cappedOutcome.status).toBe("Paused");
    expect(executions).toBe(1);
    expect(toolStartedEvents(capped).map((event) => event.callId)).toEqual(["m0"]);
  });

  it("propagates MCP provenance on tool.started without arguments", async () => {
    const fetchImpl: typeof fetch = async (_url, init) => {
      const req = JSON.parse(String(init?.body)) as { method: string; id: number };
      if (req.method === "tools/list") {
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: req.id,
            result: {
              tools: [
                {
                  name: "search_docs",
                  description: "Search docs",
                  inputSchema: { type: "object", properties: { query: { type: "string" } } },
                },
              ],
            },
          }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { content: { ok: true } } }),
        { status: 200 },
      );
    };
    const mcp = createMcpToolAdapter({
      serverUrl: "https://mcp.local/rpc",
      serverName: "docs-server",
      toolPrefix: "mcp_",
      fetchImpl,
    });
    const tools = await mcp.loadTools();

    const events: RunEvent[] = [];
    await createAgentRuntime({
      model: createScriptedModelAdapter([
        { toolCalls: [{ callId: "mc1", name: "mcp_search_docs", arguments: { query: "sentinel-args" } }] },
        { content: "done" },
      ]),
    }).run(agentWith(tools), { runId: "run-mcp", prompt: "go" }, {
      onEvent: (event) => events.push(event),
    });

    const started = toolStartedEvents(events);
    expect(started).toHaveLength(1);
    expect(started[0]).toMatchObject({
      callId: "mc1",
      toolName: "mcp_search_docs",
      attempt: 1,
      toolSource: "mcp",
      mcpServerName: "docs-server",
      mcpToolName: "search_docs",
    });
    expect(JSON.stringify(started[0])).not.toContain("sentinel-args");
  });

  it("emits the start signal for subagent/delegation tools with subagent provenance", async () => {
    const events: RunEvent[] = [];
    const delegateTool = echoTool("delegate_task", {
      source: "delegation",
      execute: async () => ({ status: "Completed" }),
    });
    await createAgentRuntime({
      model: createScriptedModelAdapter([
        { toolCalls: [{ callId: "dg1", name: "delegate_task", arguments: {} }] },
        { content: "done" },
      ]),
    }).run(agentWith([delegateTool]), { runId: "run-delegate", prompt: "go" }, {
      onEvent: (event) => events.push(event),
    });
    const started = toolStartedEvents(events);
    expect(started).toHaveLength(1);
    expect(started[0]).toMatchObject({ callId: "dg1", toolSource: "subagent", attempt: 1 });
  });

  it("keeps tool.started on the public event surface", async () => {
    const events: RunEvent[] = [];
    await createAgentRuntime({
      model: createScriptedModelAdapter([
        { toolCalls: [{ callId: "pub1", name: "read_doc", arguments: {} }] },
        { content: "done" },
      ]),
    }).run(agentWith([echoTool("read_doc")]), { runId: "run-public", prompt: "go" }, {
      onEvent: (event) => events.push(event),
    });
    const started = toolStartedEvents(events)[0]!;
    const projected = toPublicRunEvent(started);
    expect(projected).toMatchObject({ type: "tool.started", callId: "pub1", attempt: 1 });
    expect(projected?.schemaVersion).toBe(started.schemaVersion);
  });
});
