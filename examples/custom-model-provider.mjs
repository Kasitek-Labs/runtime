/**
 * Custom model-provider example — implement `ModelProviderPort` for an internal
 * or non-standard model API instead of one of the built-in providers.
 *
 * Run after `pnpm build`:
 *   node examples/custom-model-provider.mjs
 */
import { createAgentRuntime } from "../dist/index.js";

// A provider only needs `id` and `generate`. `generate` returns a ModelResponse
// and may push text chunks through `options.onDelta` while it builds the answer.
// No network, credentials or extra dependency are involved here.
const internalProvider = {
  id: "internal-echo",
  async generate(request, options = {}) {
    const prompt = request.messages.findLast((message) => message.role === "user")?.content ?? "";
    const chunks = [
      "The internal provider ",
      "received this prompt: ",
      JSON.stringify(prompt),
      ".\n",
    ];
    for (const delta of chunks) {
      options.onDelta?.({ type: "text.delta", delta });
    }
    const content = chunks.join("");
    return {
      content,
      toolCalls: [],
      finishReason: "stop",
      usage: {
        inputTokens: prompt.length,
        outputTokens: content.length,
        totalTokens: prompt.length + content.length,
      },
    };
  },
};

const runtime = createAgentRuntime({ model: internalProvider });

const agent = {
  id: "custom-provider-demo",
  instructions: "Answer with the text you receive.",
  model: { model: "internal-echo" },
};

const stream = runtime.stream(agent, { prompt: "Hello from a custom provider." });
for await (const event of stream) {
  if (event.type === "text.delta") {
    process.stdout.write(event.delta);
  }
}

const outcome = await stream.result;
console.log("status:", outcome.status);
console.log("runId:", outcome.runId);
