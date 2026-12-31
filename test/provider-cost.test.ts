import { expect, test } from "vitest";
import { createAnthropicFetchAdapter, createGoogleGeminiFetchAdapter, createOpenAICompatibleFetchAdapter, createOpenAIResponsesFetchAdapter } from "../src/index.js";
import { usageCost } from "../src/adapters/model/usage-cost.js";

const request = { model: "test-model", systemInstructions: "Test", messages: [], tools: [] };
const families = [
  { name: "chat completions", create: createOpenAICompatibleFetchAdapter,
    body: (cost: number) => ({ choices: [{ message: { content: "ok" }, finish_reason: "stop" }], usage: { prompt_tokens: 2, completion_tokens: 1, cost, cost_details: { upstream_inference_cost: cost } } }),
    events: (cost: number) => [{ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }], usage: { prompt_tokens: 2, completion_tokens: 1, cost } }] },
  { name: "responses", create: createOpenAIResponsesFetchAdapter,
    body: (cost: number) => ({ status: "completed", output_text: "ok", usage: { input_tokens: 2, output_tokens: 1, cost_usd: cost } }),
    events: (cost: number) => [{ type: "response.completed", response: { status: "completed", output_text: "ok", usage: { input_tokens: 2, output_tokens: 1, cost_usd: cost } } }] },
  { name: "anthropic", create: createAnthropicFetchAdapter,
    body: (cost: number) => ({ content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", usage: { input_tokens: 2, output_tokens: 1, costUsd: cost } }),
    events: (cost: number) => [{ type: "message_start", message: { usage: { input_tokens: 2, output_tokens: 0, costUsd: 0.00001 } } }, { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1, costUsd: cost } }] },
  { name: "google", create: createGoogleGeminiFetchAdapter,
    body: (cost: number) => ({ candidates: [{ content: { parts: [{ text: "ok" }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 2, candidatesTokenCount: 1, costUsd: cost } }),
    events: (cost: number) => [{ candidates: [{ content: { parts: [{ text: "ok" }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 2, candidatesTokenCount: 1, costUsd: cost } }] },
];
for (const family of families) for (const streaming of [false, true]) for (const cost of [0, 0.0123]) {
  test(`${family.name} preserves reported cost ${cost} with streaming=${streaming}`, async () => {
    const adapter = family.create({ apiKey: "test-key", fetchImpl: async () => streaming
      ? new Response(family.events(cost).map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } })
      : new Response(JSON.stringify(family.body(cost)), { headers: { "content-type": "application/json" } }) });
    const result = await adapter.generate(request, streaming ? { onDelta: () => {} } : undefined);
    expect(result.usage.costUsd).toBe(cost);
    expect(result.usage.inputTokens).toBe(2);
    expect(result.usage.outputTokens).toBe(1);
  });
}
test("missing and invalid costs remain unknown, including breakdowns without a total", () => {
  for (const cost of [undefined, null, -1, NaN, Infinity, "0.12"]) expect(usageCost({ cost })).toEqual({});
  expect(usageCost({ cost_details: { upstream_inference_cost: 1 } })).toEqual({});
  expect(usageCost({ costUsd: 0, cost: 2 })).toEqual({ costUsd: 0 });
});
