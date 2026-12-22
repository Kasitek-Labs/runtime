import { describe, expect, it } from "vitest";
import {
  createAgentRuntime,
  createAnthropicFetchAdapter,
  createOpenAICompatibleFetchAdapter,
  createOpenAIResponsesFetchAdapter,
  createScriptedModelAdapter,
  type AgentDefinition,
  type RunEvent,
} from "../src/index.js";

function agent(overrides: Partial<AgentDefinition> = {}): AgentDefinition {
  return {
    id: "length-agent",
    instructions: "Test",
    model: { model: "scripted" },
    context: { contextWindow: 32_000 },
    ...overrides,
  };
}

describe("output limits and genuine length finish reasons", () => {
  it("does not invent an output limit when the agent has none", async () => {
    const model = createScriptedModelAdapter([{ content: "no cap here" }]);
    const result = await createAgentRuntime({ model }).run(agent(), { prompt: "go" });
    expect(result.status).toBe("Completed");
    expect(model.calls).toHaveLength(1);
    expect(model.calls[0]?.maxOutputTokens).toBeUndefined();
  });

  it("forwards an explicit lower output limit unchanged", async () => {
    const model = createScriptedModelAdapter([{ content: "short" }]);
    await createAgentRuntime({ model }).run(
      agent({ model: { model: "scripted", maxOutputTokens: 64 } }),
      { prompt: "go" },
    );
    expect(model.calls[0]?.maxOutputTokens).toBe(64);
  });

  it("reports a model length stop as max_tokens on the run and event", async () => {
    const events: RunEvent[] = [];
    const model = createScriptedModelAdapter([
      { content: "partial answer", finishReason: "length" },
    ]);
    const result = await createAgentRuntime({ model }).run(
      agent(),
      { prompt: "go" },
      { onEvent: (event) => events.push(event) },
    );
    expect(result.status).toBe("Completed");
    if (result.status === "Completed") {
      expect(result.finishReason).toBe("max_tokens");
    }
    const completed = events.find((event) => event.type === "run.completed");
    expect(completed && completed.type === "run.completed" ? completed.finishReason : null).toBe(
      "max_tokens",
    );
  });

  it("does not turn a length stop with pending tool calls into a false truncation signal", async () => {
    const events: RunEvent[] = [];
    const model = createScriptedModelAdapter([
      {
        content: "",
        toolCalls: [{ callId: "c1", name: "noop", arguments: {} }],
        finishReason: "length",
      },
      { content: "done" },
    ]);
    const result = await createAgentRuntime({ model }).run(
      agent({
        tools: [
          {
            name: "noop",
            description: "No-op",
            inputSchema: { type: "object", properties: {} },
            execute: async () => ({ ok: true }),
          },
        ],
      }),
      { prompt: "go" },
      { onEvent: (event) => events.push(event) },
    );
    expect(result.status).toBe("Completed");
    const completed = events.find((event) => event.type === "run.completed");
    // The provider reported a tool call, so the adapter contract maps it to
    // tool_calls; the run must not claim resumable text truncation.
    expect(completed && completed.type === "run.completed" ? completed.finishReason : null).not.toBe(
      "max_tokens",
    );
  });

  it("Anthropic uses its preset maximum when no explicit limit or capability is known", async () => {
    let seenBody: Record<string, unknown> = {};
    const adapter = createAnthropicFetchAdapter({
      apiKey: "test-key",
      fetchImpl: async (_url, init) => {
        seenBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return new Response(
          JSON.stringify({
            content: [{ type: "text", text: "ok" }],
            stop_reason: "end_turn",
            usage: { input_tokens: 1, output_tokens: 1 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });
    await adapter.generate({
      model: "claude-test",
      systemInstructions: "s",
      messages: [{ role: "user", content: "hi" }],
      tools: [],
    });
    expect(seenBody.max_tokens).toBe(8192);
  });

  it("Anthropic uses the model output capability instead of an arbitrary default", async () => {
    let seenBody: Record<string, unknown> = {};
    const adapter = createAnthropicFetchAdapter({
      apiKey: "test-key",
      fetchImpl: async (_url, init) => {
        seenBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return new Response(
          JSON.stringify({
            content: [{ type: "text", text: "ok" }],
            stop_reason: "end_turn",
            usage: { input_tokens: 1, output_tokens: 1 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });
    Object.defineProperty(adapter, "capabilities", {
      value: { maxOutputTokens: 32_000 },
      configurable: true,
    });
    await adapter.generate({
      model: "claude-test",
      systemInstructions: "s",
      messages: [{ role: "user", content: "hi" }],
      tools: [],
    });
    expect(seenBody.max_tokens).toBe(32_000);
  });

  it("Anthropic honours an explicit lower limit", async () => {
    let seenBody: Record<string, unknown> = {};
    const adapter = createAnthropicFetchAdapter({
      apiKey: "test-key",
      fetchImpl: async (_url, init) => {
        seenBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return new Response(
          JSON.stringify({
            content: [{ type: "text", text: "ok" }],
            stop_reason: "end_turn",
            usage: { input_tokens: 1, output_tokens: 1 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });
    Object.defineProperty(adapter, "capabilities", {
      value: { maxOutputTokens: 32_000 },
      configurable: true,
    });
    await adapter.generate({
      model: "claude-test",
      systemInstructions: "s",
      messages: [{ role: "user", content: "hi" }],
      tools: [],
      maxOutputTokens: 128,
    });
    expect(seenBody.max_tokens).toBe(128);
  });

  it("OpenAI-compatible adapters omit max_tokens when unspecified", async () => {
    let seenBody: Record<string, unknown> = {};
    const adapter = createOpenAICompatibleFetchAdapter({
      apiKey: "test-key",
      baseUrl: "http://127.0.0.1:9/v1",
      fetchImpl: async (_url, init) => {
        seenBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return new Response(
          JSON.stringify({
            choices: [{ message: { content: "ok" }, finish_reason: "stop" }],
            usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });
    await adapter.generate({
      model: "test",
      systemInstructions: "s",
      messages: [{ role: "user", content: "hi" }],
      tools: [],
    });
    expect(seenBody.max_tokens).toBeUndefined();
  });
  it("preserves a streaming OpenAI length finish", async () => {
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          encoder.encode(
            'data: {"choices":[{"index":0,"delta":{"content":"partial"},"finish_reason":null}]}\n\n',
          ),
        );
        controller.enqueue(
          encoder.encode(
            'data: {"choices":[{"index":0,"delta":{},"finish_reason":"length"}],"usage":{"prompt_tokens":3,"completion_tokens":2,"total_tokens":5}}\n\n',
          ),
        );
        controller.enqueue(encoder.encode("data: [DONE]\n\n"));
        controller.close();
      },
    });
    const adapter = createOpenAICompatibleFetchAdapter({
      apiKey: "test-key",
      baseUrl: "http://127.0.0.1:9/v1",
      fetchImpl: async () => new Response(stream, { status: 200 }),
    });
    const response = await adapter.generate(
      { model: "test", systemInstructions: "s", messages: [{ role: "user", content: "hi" }], tools: [] },
      { onDelta: () => {} },
    );
    expect(response.finishReason).toBe("length");
  });

  it("maps a streaming Responses API incomplete response to length", async () => {
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          encoder.encode(
            'data: {"type":"response.output_text.delta","delta":"partial"}\n\n',
          ),
        );
        controller.enqueue(
          encoder.encode(
            'data: {"type":"response.incomplete","response":{"status":"incomplete","incomplete_details":{"reason":"max_output_tokens"},"output_text":"partial","usage":{"input_tokens":3,"output_tokens":2,"total_tokens":5}}}\n\n',
          ),
        );
        controller.close();
      },
    });
    const adapter = createOpenAIResponsesFetchAdapter({
      apiKey: "test-key",
      baseUrl: "http://127.0.0.1:9/v1",
      fetchImpl: async () => new Response(stream, { status: 200 }),
    });
    const response = await adapter.generate(
      { model: "test", systemInstructions: "s", messages: [{ role: "user", content: "hi" }], tools: [] },
      { onDelta: () => {} },
    );
    expect(response.finishReason).toBe("length");
  });
  it("never offers continuation for a filtered Responses API reply", async () => {
    const adapter = createOpenAIResponsesFetchAdapter({
      apiKey: "test-key",
      fetchImpl: async () => Response.json({status: "incomplete", incomplete_details: {reason: "content_filter"}}),
    });
    await expect(adapter.generate({
      model: "test", systemInstructions: "s", messages: [{ role: "user", content: "hi" }], tools: [],
    })).rejects.toThrow("incomplete output");
  });
});
