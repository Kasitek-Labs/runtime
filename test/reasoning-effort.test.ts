import { describe, expect, it } from "vitest";
import {
  createAgentRuntime,
  createAnthropicFetchAdapter,
  createGoogleGeminiFetchAdapter,
  createOpenAICompatibleFetchAdapter,
  createOpenAIResponsesFetchAdapter,
  type ModelProviderPort,
  type ModelRequest,
} from "../src/index.js";

const baseRequest = {
  model: "test-model",
  systemInstructions: "sys",
  messages: [{ role: "user" as const, content: "hi" }],
  tools: [],
};

function capturingFetch(seen: Array<Record<string, unknown>>): typeof fetch {
  return (async (_url, init) => {
    seen.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    return new Response(
      JSON.stringify({
        choices: [{ message: { content: "ok" }, finish_reason: "stop" }],
        content: [{ type: "text", text: "ok" }],
        candidates: [{ content: { parts: [{ text: "ok" }] }, finishReason: "STOP" }],
        status: "completed",
        output_text: "ok",
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }) as typeof fetch;
}

describe("reasoning effort provider requests", () => {
  it("maps reasoning effort to each protocol and preserves omission defaults", async () => {
    const seen: Array<Record<string, unknown>> = [];
    const fetchImpl = capturingFetch(seen);

    const openai = createOpenAICompatibleFetchAdapter({ apiKey: "k", fetchImpl });
    await openai.generate({ ...baseRequest, reasoningEffort: "high" });
    await openai.generate(baseRequest);
    expect(seen[0]).toMatchObject({ reasoning_effort: "high" });
    expect(seen[1]).not.toHaveProperty("reasoning_effort");

    const responses = createOpenAIResponsesFetchAdapter({ apiKey: "k", fetchImpl });
    await responses.generate({ ...baseRequest, reasoningEffort: "low" });
    await responses.generate(baseRequest);
    expect(seen[2]).toMatchObject({ reasoning: { effort: "low" } });
    expect(seen[3]).not.toHaveProperty("reasoning");

    const anthropic = createAnthropicFetchAdapter({ apiKey: "k", fetchImpl });
    await anthropic.generate({ ...baseRequest, reasoningEffort: "max" });
    await anthropic.generate(baseRequest);
    expect(seen[4]).toMatchObject({ output_config: { effort: "max" } });
    expect(seen[5]).not.toHaveProperty("output_config");

    const google = createGoogleGeminiFetchAdapter({ apiKey: "k", fetchImpl });
    await google.generate({ ...baseRequest, reasoningEffort: "xhigh" });
    await google.generate(baseRequest);
    expect(seen[6]).toMatchObject({
      generationConfig: { thinkingConfig: { thinkingLevel: "xhigh" } },
    });
    expect((seen[7]?.generationConfig as Record<string, unknown> | undefined)?.thinkingConfig).toBeUndefined();
  });

  it("resolves agent model reasoningEffort into the runtime provider request", async () => {
    const requests: ModelRequest[] = [];
    const model: ModelProviderPort = {
      id: "capture",
      async generate(request) {
        requests.push(structuredClone(request));
        return {
          content: "ok",
          toolCalls: [],
          finishReason: "stop",
          usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
        };
      },
    };
    const runtime = createAgentRuntime({ model });

    await runtime.run(
      { id: "a", instructions: "sys", model: { model: "m", reasoningEffort: "high" } },
      { prompt: "hi" },
    );
    await runtime.run(
      { id: "b", instructions: "sys", model: { model: "m" } },
      { prompt: "hi" },
    );

    expect(requests[0]?.reasoningEffort).toBe("high");
    expect(requests[1]).not.toHaveProperty("reasoningEffort");
  });
});
