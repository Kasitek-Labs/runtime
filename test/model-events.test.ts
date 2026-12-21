import { describe, expect, it } from "vitest";
import {
  RetryableOperationError,
  createAgentRuntime,
  createMcpToolAdapter,
  createScriptedModelAdapter,
  type RunEvent,
  type ToolDefinition,
} from "../src/index.js";

describe("first-class model call events", () => {
  it("emits model.started, model.failed and model.completed for retries with usage and cost provenance", async () => {
    let calls = 0;
    const model = {
      id: "test-provider",
      pricing: { inputPerMillionUsd: 2, outputPerMillionUsd: 4 },
      async generate() {
        calls += 1;
        if (calls === 1) throw new RetryableOperationError("temporary overload", { code: "RATE_LIMITED" });
        return {
          content: "ok",
          toolCalls: [],
          finishReason: "stop" as const,
          servedModel: "served-model-2",
          usage: {
            inputTokens: 100,
            outputTokens: 25,
            totalTokens: 125,
            cachedInputTokens: 20,
            reasoningTokens: 5,
          },
        };
      },
    };
    const events: RunEvent[] = [];
    const runtime = createAgentRuntime({
      model,
      // keep retry backoff instant in tests
      ...({} as Record<string, never>),
    });
    const outcome = await runtime.run(
      {
        id: "model-events",
        instructions: "sys",
        model: { model: "requested-model", retry: { maxAttempts: 2, baseDelayMs: 0 } },
      },
      { prompt: "hi", runId: "model-events" },
      { onEvent: (event) => events.push(event) },
    );
    expect(outcome.status).toBe("Completed");

    const started = events.filter((event) => event.type === "model.started");
    const failed = events.filter((event) => event.type === "model.failed");
    const completed = events.filter((event) => event.type === "model.completed");
    expect(started).toHaveLength(2);
    expect(failed).toHaveLength(1);
    expect(completed).toHaveLength(1);
    expect(started[0]).toMatchObject({
      runId: "model-events",
      turn: 1,
      provider: "test-provider",
      requestedModel: "requested-model",
      attempt: 1,
    });
    expect(started[1]).toMatchObject({ attempt: 2, requestedModel: "requested-model" });
    expect(started[0]!.callId).not.toBe(started[1]!.callId);

    expect(failed[0]).toMatchObject({
      callId: started[0]!.callId,
      attempt: 1,
      retryable: true,
      errorCode: "RATE_LIMITED",
    });
    expect(failed[0]!.latencyMs).toBeGreaterThanOrEqual(0);
    expect(typeof failed[0]!.timestampMs).toBe("number");

    expect(completed[0]).toMatchObject({
      callId: started[1]!.callId,
      provider: "test-provider",
      requestedModel: "requested-model",
      servedModel: "served-model-2",
      finishReason: "stop",
      usage: {
        inputTokens: 100,
        outputTokens: 25,
        cachedTokens: 20,
        reasoningTokens: 5,
      },
      costSource: "estimated",
      retryCount: 1,
    });
    expect(completed[0]!.costUsd).toBeCloseTo(0.0003, 12);
    expect(completed[0]!.latencyMs).toBeGreaterThanOrEqual(0);
  });

  it("delegates model call events to provider wrappers that report upstream attempts", async () => {
    const events: RunEvent[] = [];
    const wrapper = {
      id: "wrapper-provider",
      reportsProviderAttempts: true as const,
      async generate(_request: unknown, options?: { modelCallObserver?: import("../src/index.js").ModelCallObserver }) {
        const first = options?.modelCallObserver?.onStart({
          requestedModel: "m",
          provider: "wrapped-primary",
          attempt: 1,
        })!;
        options?.modelCallObserver?.onFail({
          callId: first,
          requestedModel: "m",
          provider: "wrapped-primary",
          attempt: 1,
          error: new Error("retry me"),
          retryable: true,
        });
        const second = options?.modelCallObserver?.onStart({
          requestedModel: "m",
          provider: "wrapped-primary",
          attempt: 2,
        })!;
        const response = {
          content: "done",
          toolCalls: [],
          finishReason: "stop" as const,
          servedModel: "m-served",
          usage: { inputTokens: 10, outputTokens: 4, totalTokens: 14 },
        };
        options?.modelCallObserver?.onComplete({
          callId: second,
          requestedModel: "m",
          provider: "wrapped-primary",
          response,
          retryCount: 1,
        });
        return response;
      },
    };
    const outcome = await createAgentRuntime({ model: wrapper }).run(
      { id: "wrapped-events", instructions: "sys", model: { model: "m" } },
      { prompt: "hi", runId: "wrapped-run" },
      { onEvent: (event) => events.push(event) },
    );
    expect(outcome.status).toBe("Completed");
    const started = events.filter((event) => event.type === "model.started");
    const failed = events.filter((event) => event.type === "model.failed");
    const completed = events.filter((event) => event.type === "model.completed");
    expect(started).toHaveLength(2);
    expect(failed).toHaveLength(1);
    expect(completed).toHaveLength(1);
    expect(started[0]).toMatchObject({ provider: "wrapped-primary", attempt: 1 });
    expect(completed[0]).toMatchObject({
      provider: "wrapped-primary",
      servedModel: "m-served",
      retryCount: 1,
    });
  });

  it("marks unavailable usage and cost explicitly when the provider omits usage", async () => {
    const events: RunEvent[] = [];
    await createAgentRuntime({
      model: {
        id: "usage-missing",
        async generate() {
          return {
            content: "ok",
            toolCalls: [],
            finishReason: "stop",
            usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, usageReported: false },
          };
        },
      },
    }).run(
      { id: "usage-missing-run", instructions: "sys", model: { model: "m" } },
      { prompt: "hi" },
      { onEvent: (event) => events.push(event) },
    );
    const completed = events.find((event) => event.type === "model.completed");
    expect(completed).toMatchObject({
      usage: { inputTokens: null, outputTokens: null, cachedTokens: null, reasoningTokens: null },
      costUsd: null,
      costSource: "unavailable",
    });
  });

  it("uses provider cost when reported and marks unavailable costs explicitly", async () => {
    const providerCostEvents: RunEvent[] = [];
    await createAgentRuntime({
      model: createScriptedModelAdapter([
        { content: "paid", usage: { inputTokens: 10, outputTokens: 5, costUsd: 0.42 } },
      ]),
    }).run(
      { id: "cost-provider", instructions: "sys", model: { model: "m" } },
      { prompt: "hi" },
      { onEvent: (event) => providerCostEvents.push(event) },
    );
    const paid = providerCostEvents.find((event) => event.type === "model.completed");
    expect(paid).toMatchObject({
      costUsd: 0.42,
      costSource: "provider",
      usage: { cachedTokens: null, reasoningTokens: null },
    });

    const unknownEvents: RunEvent[] = [];
    await createAgentRuntime({
      model: createScriptedModelAdapter([{ content: "free", usage: { inputTokens: 10, outputTokens: 5 } }]),
    }).run(
      { id: "cost-unknown", instructions: "sys", model: { model: "m" } },
      { prompt: "hi" },
      { onEvent: (event) => unknownEvents.push(event) },
    );
    const unknown = unknownEvents.find((event) => event.type === "model.completed");
    expect(unknown).toMatchObject({ costUsd: null, costSource: "unavailable" });
  });
});

describe("tool event provenance and latency", () => {
  it("emits MCP provenance and latency on tool events without leaking into timeline", async () => {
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
      await new Promise((resolve) => setTimeout(resolve, 5));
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
    expect(tools[0]).toMatchObject({
      name: "mcp_search_docs",
      source: "mcp",
      mcpServerName: "docs-server",
      mcpToolName: "search_docs",
    });

    const events: RunEvent[] = [];
    const outcome = await createAgentRuntime({
      model: createScriptedModelAdapter([
        { toolCalls: [{ callId: "c1", name: "mcp_search_docs", arguments: { query: "x" } }] },
        { content: "done" },
      ]),
    }).run(
      { id: "tool-events", instructions: "sys", model: { model: "m" }, tools },
      { prompt: "search" },
      { onEvent: (event) => events.push(event) },
    );
    expect(outcome.status).toBe("Completed");
    const requested = events.find((event) => event.type === "tool.requested");
    const completed = events.find((event) => event.type === "tool.completed");
    expect(requested).toMatchObject({
      toolName: "mcp_search_docs",
      toolSource: "mcp",
      mcpServerName: "docs-server",
      mcpToolName: "search_docs",
    });
    expect(completed).toMatchObject({
      toolName: "mcp_search_docs",
      toolSource: "mcp",
      mcpServerName: "docs-server",
      mcpToolName: "search_docs",
      isError: false,
    });
    if (completed?.type === "tool.completed") {
      expect(completed.latencyMs).toBeGreaterThanOrEqual(0);
    }
  });

  it("emits subagent provenance for delegation tools and builtin defaults", async () => {
    const events: RunEvent[] = [];
    const builtin: ToolDefinition = {
      name: "echo_tool",
      description: "Echo",
      inputSchema: { type: "object", properties: {} },
      execute: async (args) => args,
    };
    const echoTool = builtin;
    const delegateTool: ToolDefinition = {
      name: "delegate_task",
      description: "Delegate",
      inputSchema: { type: "object", properties: {} },
      source: "delegation",
      execute: async () => ({ status: "Completed" }),
    };
    const outcome = await createAgentRuntime({
      model: createScriptedModelAdapter([
        {
          toolCalls: [
            { callId: "b1", name: "echo_tool", arguments: { x: 1 } },
            { callId: "d1", name: "delegate_task", arguments: {} },
          ],
        },
        { content: "ok" },
      ]),
    }).run(
      { id: "builtin-events", instructions: "sys", model: { model: "m" }, tools: [echoTool, delegateTool] },
      { prompt: "go" },
      { onEvent: (event) => events.push(event) },
    );
    expect(outcome.status).toBe("Completed");
    const builtinCompleted = events.find(
      (event) => event.type === "tool.completed" && event.toolName === "echo_tool",
    );
    expect(builtinCompleted).toMatchObject({ toolSource: "builtin" });
    const delegatedCompleted = events.find(
      (event) => event.type === "tool.completed" && event.toolName === "delegate_task",
    );
    expect(delegatedCompleted).toMatchObject({ toolSource: "subagent" });
  });
});
