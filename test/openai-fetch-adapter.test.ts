import { describe, expect, it } from "vitest";
import {
  OpenAICompatibleFetchAdapter,
  RetryableOperationError,
  TerminalRunError,
  createAgentRuntime,
  type AgentDefinition,
  type RunEvent,
} from "../src/index.js";

const TEST_API_KEY = "sk-test-secret-key-000000";

function request() {
  return {
    model: "gpt-test",
    systemInstructions: "sys",
    messages: [{ role: "user" as const, content: "hi" }],
    tools: [],
  };
}

function jsonResponse(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function runtimeAgent(maxAttempts: number): AgentDefinition {
  return {
    id: "stage-3b-agent",
    instructions: "Be concise.",
    model: {
      model: "gpt-test",
      maxOutputTokens: 256,
      retry: { maxAttempts, baseDelayMs: 0 },
    },
    context: { contextWindow: 10_000 },
  };
}

async function captureAdapterError(status: number, body: BodyInit | null): Promise<unknown> {
  const adapter = new OpenAICompatibleFetchAdapter({
    apiKey: TEST_API_KEY,
    fetchImpl: async () => new Response(body, { status }),
  });
  try {
    await adapter.generate(request());
  } catch (error) {
    return error;
  }
  throw new Error("expected adapter.generate to reject");
}

async function runWithProviderResponse(
  status: number,
  body: BodyInit | null,
  maxAttempts: number,
) {
  let calls = 0;
  const adapter = new OpenAICompatibleFetchAdapter({
    apiKey: TEST_API_KEY,
    fetchImpl: async () => {
      calls += 1;
      return new Response(body, { status });
    },
  });
  const events: RunEvent[] = [];
  const result = await createAgentRuntime({ model: adapter }).run(
    runtimeAgent(maxAttempts),
    { prompt: "hello", runId: "stage-3b-run" },
    { onEvent: (event) => events.push(event) },
  );
  return { calls, result, events };
}

describe("OpenAICompatibleFetchAdapter", () => {
  it("parses non-streaming tool calls and usage cleanly", async () => {
    const adapter = new OpenAICompatibleFetchAdapter({
      apiKey: "sk-test",
      baseUrl: "https://example.invalid/v1",
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: null,
                  tool_calls: [
                    {
                      id: "call_abc",
                      type: "function",
                      function: { name: "lookup_menu", arguments: '{"partySize":8}' },
                    },
                  ],
                },
                finish_reason: "tool_calls",
              },
            ],
            usage: { prompt_tokens: 30, completion_tokens: 12, total_tokens: 42 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    });

    const res = await adapter.generate({
      model: "gpt-test",
      systemInstructions: "sys",
      messages: [{ role: "user", content: "hi" }],
      tools: [],
    });

    expect(res.finishReason).toBe("tool_calls");
    expect(res.toolCalls).toEqual([
      { callId: "call_abc", name: "lookup_menu", arguments: { partySize: 8 } },
    ]);
    expect(res.usage.totalTokens).toBe(42);
  });

  it("streams SSE text deltas and fragmented tool call arguments", async () => {
    const ssePayload = [
      'data: {"choices":[{"delta":{"content":"Hello "}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"world"}}]}\n\n',
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"ping","arguments":"{\\"x\\":"}}]}}]}\n\n',
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"1}"}}]},"finish_reason":"tool_calls"}]}\n\n',
      'data: {"choices":[],"usage":{"prompt_tokens":10,"completion_tokens":5,"total_tokens":15}}\n\n',
      "data: [DONE]\n\n",
    ].join("");

    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(ssePayload.slice(0, 75)));
        controller.enqueue(encoder.encode(ssePayload.slice(75)));
        controller.close();
      },
    });

    const adapter = new OpenAICompatibleFetchAdapter({
      apiKey: "sk-test",
      fetchImpl: async () => new Response(stream, { status: 200 }),
    });

    const deltas: string[] = [];
    const res = await adapter.generate(
      {
        model: "gpt-test",
        systemInstructions: "sys",
        messages: [{ role: "user", content: "hi" }],
        tools: [],
      },
      { onDelta: (d) => deltas.push(d.delta) },
    );

    expect(deltas).toEqual(["Hello ", "world"]);
    expect(res.content).toBe("Hello world");
    expect(res.toolCalls).toEqual([{ callId: "call_1", name: "ping", arguments: { x: 1 } }]);
    expect(res.usage.totalTokens).toBe(15);
  });

  it("extracts DSML tool calls returned as assistant content", async () => {
    const zeroWidth = "\u200B";
    const bar = "\uFF5C";
    const content = [
      `<${zeroWidth}${bar}DSML${bar}calls>`,
      `<${zeroWidth}${bar}DSML${bar}invoke name="search_tools">`,
      `<${zeroWidth}${bar}DSML${bar}parameter name="query" string="true">archive_item<${zeroWidth}/${bar}DSML${bar}parameter>`,
      `<${zeroWidth}/${bar}DSML${bar}invoke>`,
      `<${zeroWidth}/${bar}DSML${bar}calls>`,
    ].join("\n");
    const adapter = new OpenAICompatibleFetchAdapter({
      apiKey: "sk-test",
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            choices: [{ message: { content }, finish_reason: "stop" }],
            usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    });

    const res = await adapter.generate({
      model: "nemotron-test",
      systemInstructions: "sys",
      messages: [{ role: "user", content: "delete the test item" }],
      tools: [],
    });

    expect(res.content).toBe("");
    expect(res.finishReason).toBe("tool_calls");
    expect(res.toolCalls).toHaveLength(1);
    expect(res.toolCalls[0]).toMatchObject({
      name: "search_tools",
      arguments: { query: "archive_item" },
    });
  });

  it("maps 429/5xx to RetryableOperationError and 401 to TerminalRunError", async () => {
    const retryAdapter = new OpenAICompatibleFetchAdapter({
      apiKey: "sk-test",
      fetchImpl: async () => new Response("rate limited", { status: 429 }),
    });
    await expect(
      retryAdapter.generate({
        model: "m",
        systemInstructions: "s",
        messages: [],
        tools: [],
      }),
    ).rejects.toThrow(RetryableOperationError);

    const authAdapter = new OpenAICompatibleFetchAdapter({
      apiKey: "sk-bad",
      fetchImpl: async () => new Response("unauthorized", { status: 401 }),
    });
    await expect(
      authAdapter.generate({
        model: "m",
        systemInstructions: "s",
        messages: [],
        tools: [],
      }),
    ).rejects.toThrow(TerminalRunError);
  });

  it("fails fast on HTTP 402 INSUFFICIENT_CREDITS and preserves code and message", async () => {
    const body = JSON.stringify({
      error: { code: "INSUFFICIENT_CREDITS", message: "Out of credits" },
    });

    const error = await captureAdapterError(402, body);
    expect(error).toBeInstanceOf(TerminalRunError);
    expect(error).not.toBeInstanceOf(RetryableOperationError);
    const typed = error as TerminalRunError;
    expect(typed.retryable).toBe(false);
    expect(typed.message).toContain("INSUFFICIENT_CREDITS");
    expect(typed.message).toContain("Out of credits");
    expect(typed.details).toMatchObject({
      status: 402,
      code: "INSUFFICIENT_CREDITS",
      message: "Out of credits",
    });

    const { calls, result, events } = await runWithProviderResponse(402, body, 4);
    expect(calls).toBe(1);
    expect(result.status).toBe("Failed");
    if (result.status === "Failed") {
      expect(result.error.code).toBe("TERMINAL_RUN_ERROR");
      expect(result.error.message).toContain("INSUFFICIENT_CREDITS");
      expect(result.error.message).toContain("Out of credits");
    }
    expect(events.filter((event) => event.type === "run.retried")).toHaveLength(0);
    const failedModelCalls = events.filter((event) => event.type === "model.failed");
    expect(failedModelCalls).toHaveLength(1);
    expect(failedModelCalls[0]).toMatchObject({
      errorCode: "INSUFFICIENT_CREDITS",
      retryable: false,
    });
  });

  it("fails fast on HTTP 402 PLAN_REQUIRED and preserves code and message", async () => {
    const body = JSON.stringify({
      error: { code: "PLAN_REQUIRED", message: "Upgrade required" },
    });

    const error = await captureAdapterError(402, body);
    expect(error).toBeInstanceOf(TerminalRunError);
    const typed = error as TerminalRunError;
    expect(typed.retryable).toBe(false);
    expect(typed.message).toContain("PLAN_REQUIRED");
    expect(typed.message).toContain("Upgrade required");
    expect(typed.details).toMatchObject({
      status: 402,
      code: "PLAN_REQUIRED",
      message: "Upgrade required",
    });

    const { calls, result, events } = await runWithProviderResponse(402, body, 4);
    expect(calls).toBe(1);
    expect(result.status).toBe("Failed");
    if (result.status === "Failed") {
      expect(result.error.message).toContain("PLAN_REQUIRED");
      expect(result.error.message).toContain("Upgrade required");
    }
    expect(events.filter((event) => event.type === "run.retried")).toHaveLength(0);
    expect(events.filter((event) => event.type === "model.failed")).toHaveLength(1);
  });

  it("fails fast on HTTP 429 DAILY_TOKEN_QUOTA_EXCEEDED and preserves its real message", async () => {
    const body = JSON.stringify({
      code: "DAILY_TOKEN_QUOTA_EXCEEDED",
      message: "Daily token quota exceeded",
    });

    const error = await captureAdapterError(429, body);
    expect(error).toBeInstanceOf(TerminalRunError);
    expect(error).not.toBeInstanceOf(RetryableOperationError);
    const typed = error as TerminalRunError;
    expect(typed.retryable).toBe(false);
    expect(typed.message).toContain("DAILY_TOKEN_QUOTA_EXCEEDED");
    expect(typed.message).toContain("Daily token quota exceeded");
    expect(typed.message).not.toContain("transient HTTP 429");
    expect(typed.details).toMatchObject({
      status: 429,
      code: "DAILY_TOKEN_QUOTA_EXCEEDED",
      message: "Daily token quota exceeded",
    });

    const { calls, result, events } = await runWithProviderResponse(429, body, 4);
    expect(calls).toBe(1);
    expect(result.status).toBe("Failed");
    if (result.status === "Failed") {
      expect(result.error.message).toContain("DAILY_TOKEN_QUOTA_EXCEEDED");
      expect(result.error.message).toContain("Daily token quota exceeded");
    }
    expect(events.filter((event) => event.type === "run.retried")).toHaveLength(0);
    const failedModelCalls = events.filter((event) => event.type === "model.failed");
    expect(failedModelCalls).toHaveLength(1);
    expect(failedModelCalls[0]).toMatchObject({
      errorCode: "DAILY_TOKEN_QUOTA_EXCEEDED",
      retryable: false,
    });
  });

  it("fails fast on other explicit quota-exhaustion codes on HTTP 429", async () => {
    const cases: Array<{ body: unknown; code: string; message: string }> = [
      {
        body: {
          error: {
            code: "DAILY_REQUEST_QUOTA_EXCEEDED",
            message: "Daily request quota exceeded",
          },
        },
        code: "DAILY_REQUEST_QUOTA_EXCEEDED",
        message: "Daily request quota exceeded",
      },
      {
        body: {
          error: {
            code: "insufficient_quota",
            type: "insufficient_quota",
            message: "You exceeded your current quota",
          },
        },
        code: "insufficient_quota",
        message: "You exceeded your current quota",
      },
      {
        body: { code: "billing_hard_limit_reached", message: "Hard limit reached" },
        code: "billing_hard_limit_reached",
        message: "Hard limit reached",
      },
    ];
    for (const testCase of cases) {
      const error = await captureAdapterError(429, JSON.stringify(testCase.body));
      expect(error).toBeInstanceOf(TerminalRunError);
      const typed = error as TerminalRunError;
      expect(typed.retryable).toBe(false);
      expect(typed.message).toContain(testCase.code);
      expect(typed.message).toContain(testCase.message);
      expect(typed.details).toMatchObject({
        status: 429,
        code: testCase.code,
        message: testCase.message,
      });
    }
  });

  it("keeps transient HTTP 429 RATE_LIMITED retryable and includes parsed message", async () => {
    const body = JSON.stringify({
      error: { code: "RATE_LIMITED", message: "Too many requests" },
    });

    const error = await captureAdapterError(429, body);
    expect(error).toBeInstanceOf(RetryableOperationError);
    expect(error).not.toBeInstanceOf(TerminalRunError);
    const typed = error as RetryableOperationError;
    expect(typed.retryable).toBe(true);
    expect(typed.message).toContain("RATE_LIMITED");
    expect(typed.message).toContain("Too many requests");
    expect(typed.details).toMatchObject({
      status: 429,
      code: "RATE_LIMITED",
      message: "Too many requests",
    });

    const { calls, result, events } = await runWithProviderResponse(429, body, 3);
    expect(calls).toBe(3);
    expect(result.status).toBe("Failed");
    expect(events.filter((event) => event.type === "run.retried")).toHaveLength(2);
    expect(events.filter((event) => event.type === "model.failed")).toHaveLength(3);
  });

  it("keeps rate_limit_error and empty-body HTTP 429 responses retryable", async () => {
    const rateLimitBody = JSON.stringify({
      error: {
        type: "rate_limit_error",
        code: "rate_limit_exceeded",
        message: "Rate limit reached for requests",
      },
    });
    const error = await captureAdapterError(429, rateLimitBody);
    expect(error).toBeInstanceOf(RetryableOperationError);
    const typed = error as RetryableOperationError;
    expect(typed.message).toContain("Rate limit reached for requests");
    expect(typed.details).toMatchObject({ status: 429, type: "rate_limit_error" });

    const emptyError = await captureAdapterError(429, "");
    expect(emptyError).toBeInstanceOf(RetryableOperationError);
    expect((emptyError as RetryableOperationError).message).toBe(
      "Model provider returned transient HTTP 429",
    );

    const { calls, events } = await runWithProviderResponse(429, "", 2);
    expect(calls).toBe(2);
    expect(events.filter((event) => event.type === "run.retried")).toHaveLength(1);
  });

  it("keeps HTTP 500 and 503 responses retryable", async () => {
    for (const status of [500, 503]) {
      const error = await captureAdapterError(status, "upstream unavailable");
      expect(error).toBeInstanceOf(RetryableOperationError);
      const typed = error as RetryableOperationError;
      expect(typed.retryable).toBe(true);
      expect(typed.details).toMatchObject({ status, body: "upstream unavailable" });

      const { calls, result, events } = await runWithProviderResponse(
        status,
        "upstream unavailable",
        2,
      );
      expect(calls).toBe(2);
      expect(result.status).toBe("Failed");
      expect(events.filter((event) => event.type === "run.retried")).toHaveLength(1);
    }
  });

  it("bounds error fields and redacts credential material", async () => {
    const body = JSON.stringify({
      error: {
        code: "X".repeat(300),
        message: `${TEST_API_KEY} ${"detail ".repeat(200)}`,
      },
    });
    const error = await captureAdapterError(402, body);
    expect(error).toBeInstanceOf(TerminalRunError);
    const typed = error as TerminalRunError;
    expect(typed.message).not.toContain(TEST_API_KEY);
    expect(typed.message).toContain("[REDACTED]");
    const details = typed.details as { code: string; message: string; body: string };
    expect(details.code.length).toBeLessThanOrEqual(128);
    expect(details.message.length).toBeLessThanOrEqual(500);
    expect(details.body.length).toBeLessThanOrEqual(2_000);
    expect(details.body).not.toContain(TEST_API_KEY);
  });
});
