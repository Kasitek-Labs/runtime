# Quickstart: use the runtime in your project

This guide takes you from an empty Node.js project to a working agent, then shows the features you are most likely to need next. For a method-by-method lookup, see the [API reference](../api/README.md).

## Requirements

- **Node.js 24 or newer**
- An **ESM** project (`"type": "module"` in `package.json`, or a `.mjs` file)
- An API key for a model provider, unless you use the scripted adapter below

The runtime has zero runtime dependencies and ships its own TypeScript declarations.

## Install

```bash
npm install @kasitek/runtime
```

Or with pnpm:

```bash
pnpm add @kasitek/runtime
```

## First run without an API key

The scripted model adapter lets you exercise the full runtime loop offline and deterministically. Create `index.mjs`:

```js
import {
  createAgentRuntime,
  createScriptedModelAdapter,
} from "@kasitek/runtime";

const runtime = createAgentRuntime({
  model: createScriptedModelAdapter([
    { content: "Hello from @kasitek/runtime." },
  ]),
});

const result = await runtime.run(
  {
    id: "assistant",
    instructions: "Reply briefly.",
    model: { model: "scripted" },
  },
  { prompt: "Hello" },
);

console.log(result.status); // Completed
console.log(result.output); // Hello from @kasitek/runtime.
```

```bash
node index.mjs
```

Set `"type": "module"` in `package.json` if you use a `.js` file instead of `.mjs`.

## Switch to a real model

Replace the scripted adapter with a provider adapter. The same agent definition works unchanged.

```js
import {
  createAgentRuntime,
  createProviderModelAdapter,
} from "@kasitek/runtime";

const runtime = createAgentRuntime({
  model: createProviderModelAdapter({
    provider: "openai", // or "anthropic", "google", "deepseek", "openrouter", ...
    apiKey: process.env.OPENAI_API_KEY,
  }),
});

const result = await runtime.run(
  {
    id: "assistant",
    instructions: "You are a helpful assistant.",
    model: { model: "gpt-4o-mini" },
  },
  { prompt: "Hello" },
);
```

Use `listModelProviderPresets()` to see the built-in provider ids. For an OpenAI-compatible endpoint that is not in the preset list, use `createOpenAICompatibleFetchAdapter({ baseUrl, apiKey })` or `createProviderModelAdapter({ provider: "openai", baseUrl, apiKey })`.

## Add a tool

Tools are plain objects with a JSON schema and an `execute` function. Return JSON-serializable values.

```js
const getTime = {
  name: "get_time",
  description: "Get the current time.",
  inputSchema: {
    type: "object",
    properties: {},
    additionalProperties: false,
  },
  execute: async () => ({ time: new Date().toISOString() }),
};

const result = await runtime.run(
  {
    id: "assistant",
    instructions: "Use tools when they help.",
    model: { model: "gpt-4o-mini" },
    tools: [getTime],
    limits: { maxTurns: 6, maxToolCalls: 6 },
  },
  { prompt: "What time is it?" },
);
```

Tool calls are model-driven. If a tool needs a permission, add `requiredGrants` and set `defaultIdentity.grants` on the runtime (or `identity` per run).

## Stream events

`runtime.stream()` returns an async iterable of public run events plus a `result` promise. The event stream is what a UI subscribes to.

```js
const stream = runtime.stream(agent, { prompt: "Explain durable execution." });

for await (const event of stream) {
  if (event.type === "text.delta") {
    process.stdout.write(event.delta);
  } else if (event.type === "tool.requested") {
    console.log(`\n[tool] ${event.toolName}(${JSON.stringify(event.arguments)})`);
  } else if (event.type === "tool.started") {
    console.log(`\n[running] ${event.toolName} (attempt ${event.attempt})`);
  }
}

const outcome = await stream.result;
```

Other useful events include `run.started`, `turn.completed`, `tool.completed`, `run.waiting`, `run.completed`, `run.failed`, and `run.cancelled`. The full union is exported as `RunEvent`.

`tool.requested` is emitted before authorization and approval, so it means "the model asked for this". `tool.started` is emitted immediately before the real invocation, so it is the only event that proves a tool actually ran. A denied or approval-waiting call never emits `tool.started`.

## Require approval for sensitive tools

Mark a tool with `requiresApproval: true`. With the default local execution adapter and no approval handler, the run suspends instead of executing the tool.

```js
import { createLocalExecutionAdapter } from "@kasitek/runtime";

const runtime = createAgentRuntime({
  model,
  executionAdapter: createLocalExecutionAdapter(), // no onApproval handler
});

const waiting = await runtime.run(agent, { prompt: "Delete draft.txt." });

if (waiting.status === "Waiting") {
  console.log(waiting.pendingApprovals);

  const completed = await runtime.resume(agent, waiting.state, {
    approvalDecision: { approved: true, decidedBy: "user-123" },
  });
}
```

In a real application the decision comes from your approval UI or queue. You can also pass `createLocalExecutionAdapter({ onApproval: async (request) => ({ approved: true }) })` for a synchronous handler, or implement `ApprovalStore` for sticky decisions.

## Delegate to another agent

`createDelegationTool` turns a child agent into a tool that a parent agent can call. The child runs on the same runtime and consumes the same model adapter.

```js
import { createDelegationTool } from "@kasitek/runtime";

const billingAgent = {
  id: "billing-specialist",
  instructions: "Answer billing questions.",
  model: { model: "gpt-4o-mini" },
};

const delegateToBilling = createDelegationTool({
  name: "delegate_to_billing",
  description: "Delegate a billing question to the billing specialist.",
  targetAgent: billingAgent,
});

const supervisor = {
  id: "supervisor",
  instructions: "Delegate billing questions.",
  model: { model: "gpt-4o-mini" },
  tools: [delegateToBilling],
};
```

For session-backed delegation, handoffs, and agent-to-agent transports, see the [API reference](../api/README.md) and the architecture decisions in this repository.

## Make runs durable

The built-in adapters are `local` (in-process, no recovery) and `replay` (deterministic tests). For crash recovery and durable approvals, pair the runtime with [KasiTek Execution](https://github.com/Kasitek-Labs/execution):

```bash
npm install @kasitek/execution-client
```

```ts
import { ApprovalSuspensionSignal, createAgentRuntime } from "@kasitek/runtime";
import { DurableExecutionAdapter, EngineClient } from "@kasitek/execution-client";

const client = new EngineClient({
  baseUrl: "http://127.0.0.1:8080",
  token: "dev-token",
  tenantId: "default",
});

const lease = await client.lease("worker-1", 30_000);
if (!lease) throw new Error("no work");

const adapter = new DurableExecutionAdapter({
  client,
  lease,
  suspension: (opId) => new ApprovalSuspensionSignal(opId),
});

const runtime = createAgentRuntime({ model, executionAdapter: adapter });
const result = await runtime.run(agent, {
  runId: lease.execution_id,
  prompt: "Process order #1042",
});

await client.complete(lease, result);
adapter.dispose();
```

Resume interrupted work with the **same `runId`**; committed model and tool steps are replayed from the journal instead of being called again. See the [execution client README](https://github.com/Kasitek-Labs/execution/tree/main/sdk/typescript) for the full worker loop.

## Production checklist

- **Pin the version** while the runtime is pre-1.0: `"@kasitek/runtime": "0.1.0"`. The public API can change in minor releases until 1.0.
- **Use an ESM project** and Node.js 24+.
- **Set limits** (`limits.maxTurns`, `maxToolCalls`, token/cost limits) so a runaway loop cannot run forever.
- **Do not expose provider keys** in browser code; run the runtime on the server.
- **Persist run state** when you need recovery. The local adapter is intentionally in-process only.
- **Redact output** before logging if prompts or tool results contain secrets; the runtime exposes configurable secret redaction.

## Troubleshooting

| Symptom | Cause |
|---|---|
| `Cannot use import statement outside a module` or `ERR_REQUIRE_ESM` | The project is CommonJS. Add `"type": "module"` or use `.mjs`/ESM imports. |
| `Unsupported engine` or syntax errors on install | Node.js is older than 24. Upgrade Node. |
| `Unknown built-in model provider preset` | Check the provider id with `listModelProviderPresets()`. |
| Provider returns `401`/`403` | Missing or invalid API key, or the key does not have access to the selected model. |
| `runtime.run()` returns `Waiting` | A tool requires approval. Inspect `pendingApprovals`, then call `runtime.resume()` with a decision. |
| Tool never executes | Check `requiredGrants` against the run identity grants, and any approval policy on the agent. |

## Next steps

- [API reference](../api/README.md)
- [Examples](../../examples/README.md)
- [Architecture documentation](../README.md)
