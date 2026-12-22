# API reference

Reference for the public API of `@kasitek/runtime` v0.1.0. The package is ESM-only and requires Node.js 24 or newer.

For a guided introduction, start with the [quickstart](../guides/quickstart.md). Type declarations are included in the package; your editor can show the full field-level documentation.

## Entry points

| Import | Contains |
|---|---|
| `@kasitek/runtime` | Runtime, contracts, core adapters, delegation/session helpers, policy helpers |
| `@kasitek/runtime/contracts` | Types and pure helpers for run state, events, approvals, ports |
| `@kasitek/runtime/adapters/local` | `createLocalExecutionAdapter` |
| `@kasitek/runtime/adapters/replay` | `createReplayTestAdapter` |
| `@kasitek/runtime/adapters/scripted-model` | `createScriptedModelAdapter` |
| `@kasitek/runtime/adapters/openai-fetch` | `createOpenAICompatibleFetchAdapter` |
| `@kasitek/runtime/adapters/openai-responses-fetch` | `createOpenAIResponsesFetchAdapter` |
| `@kasitek/runtime/adapters/anthropic-fetch` | `createAnthropicFetchAdapter` |
| `@kasitek/runtime/adapters/google-fetch` | `createGoogleGeminiFetchAdapter` |
| `@kasitek/runtime/adapters/providers` | `createProviderModelAdapter`, `createMultiProviderModelAdapter` |
| `@kasitek/runtime/adapters/memory` | In-memory memory and knowledge adapters |
| `@kasitek/runtime/adapters/mcp` | `createMcpToolAdapter` |
| `@kasitek/runtime/adapters/telemetry` | `createOpenTelemetrySink` |
| `@kasitek/runtime/adapters/session-a2a` | A2A session transport |
| `@kasitek/runtime/adapters/session-file` | File-backed session stores (Node.js) |

Everything below is also exported from the package root unless noted.

## `createAgentRuntime(config)`

Creates an `AgentRuntime`. The only required field is `model`.

```ts
const runtime = createAgentRuntime({
  model: createProviderModelAdapter({ provider: "openai", apiKey }),
  executionAdapter: createLocalExecutionAdapter(),
  defaultIdentity: { principalId: "user-1", grants: ["files:read"] },
});
```

| `AgentRuntimeConfig` field | Type | Purpose |
|---|---|---|
| `model` | `ModelProviderPort` | Default model adapter. Required. |
| `executionAdapter` | `ExecutionAdapter` | Step/approval boundary. Defaults to `LocalExecutionAdapter`. |
| `defaultIdentity` | `RunIdentity` | Default `{ tenantId?, principalId, grants }`. Defaults to anonymous with no grants. |
| `memory` | `MemoryPort` | Long-term memory adapter. |
| `knowledge` | `KnowledgePort` | Retrieval/knowledge adapter. |
| `telemetry` | `TelemetrySink` | Metrics and span sink. |
| `strategy` | `ExecutionStrategy` | Custom loop strategy. |
| `approvalStore` | `ApprovalStore` | Sticky approval decisions. |
| `approvalReviewer` | `ApprovalReviewer` | Automated approval review. |
| `source` | `RunSource` | Source metadata attached to runs. |
| `deps` | `unknown` | Host dependencies passed to tools. |

### `AgentRuntime` methods

| Method | Returns | Notes |
|---|---|---|
| `run(agent, input, options?)` | `Promise<RunOutcome>` | Runs to a terminal state or `Waiting`/`Paused`. |
| `stream(agent, input, options?)` | `RunStream` | Async iterable of `RunEvent` plus `.result`. |
| `start(agent, input, options?)` | `RunHandle` | Starts without awaiting; exposes `state`, `result`, `steer`, `followUp`, `cancel`. |
| `resume(agent, state, options?)` | `Promise<RunOutcome>` | Continues a suspended run. Pass `approvalDecision` for approvals. |

`runAgent(agent, input, config)` and `streamAgent(agent, input, config)` are one-shot helpers that create a runtime for the call.

`RunOptions` can override `identity`, `model`, `executionAdapter`, `memory`, `knowledge`, `telemetry`, `strategy`, `deps`, `signal`, `onEvent`, `source`, `approvalStore`, and `approvalReviewer` per run. `ResumeOptions` adds `approvalDecision`.

`RunStream` is an `AsyncIterable<RunEvent>` and also exposes `runId`, `state`, `result`, `steer(message)`, `followUp(message)`, and `cancel(reason?)`.

## Agent definition

| Field | Type | Purpose |
|---|---|---|
| `id` | `string` | Stable agent id. Required. |
| `instructions` | `string` | System instructions. Required. |
| `model` | `ModelConfig` | At minimum `{ model: "gpt-4o-mini" }`; may set `provider`, `temperature`, `maxOutputTokens`, `fallbacks`. |
| `tools` | `ToolDefinition[]` | Tools available on every turn. |
| `toolCatalog` | `ToolDefinition[]` | Tools discoverable/loadable on demand. |
| `limits` | `RunLimits` | Turn, tool-call, token, cost, duration, and concurrency caps. |
| `budget` | `CommercialBudget` | Control-plane budget; produces a budget outcome instead of a user error. |
| `approvalPolicy` | `ApprovalPolicy` | `ask`, `auto`, `full`, or `custom` with rules. |
| `context` | `ContextPolicy` | Context window, compaction, and retrieval policy. |
| `memory` | `MemoryPolicy` | Memory read/write policy. |
| `retrieval` | `RetrievalConfig` | Knowledge retrieval settings. |
| `outputSchema` | `JsonSchema` | Structured final output; retries with `outputRetries`. |
| `fallbacks` | `ModelFallback[]` | Alternate models on failure. |
| `hooks` | `RuntimeHooks` | `onInput`, `beforeModel`, `afterModel`, `beforeTool`, `afterTool`, `onOutput`. |
| `prepareStep` | `PrepareStepHook` | Rewrite messages/tools/model before a turn. |
| `stopWhen` | `StopWhen` | Custom stop predicate. |
| `sessionPolicy` | `AgentSessionPolicy` | Session/child-agent behavior. |
| `handoffs` | `HandoffTarget[]` | Agent handoff targets. |
| `metadata` | `JsonObject` | Host metadata. |

`RunLimits` includes `maxTurns`, `maxToolCalls`, `maxDurationMs`, `maxInputTokens`, `maxOutputTokens`, `maxTotalTokens`, `maxCostUsd`, `maxConcurrentTools`, and `maxLoadedTools`.

### Output limits and finish reasons

`model.maxOutputTokens` is optional and is forwarded unchanged when set; the runtime does not add a default output limit. Adapters omit the provider field when it is absent, except protocols that require one (Anthropic), which use the model's advertised output capability.

When the provider stops because it reached that limit, the model response has `finishReason: "length"`, and a completed run reports `finishReason: "max_tokens"` in both `run.completed` and the `Completed` outcome. That flag means the visible text is genuinely truncated; it is never inferred from turn, budget or token-accounting limits (those report `budget` or `limit`).

## Tool definition

```ts
const tool: ToolDefinition = {
  name: "lookup_order",
  description: "Look up an order by id.",
  inputSchema: {
    type: "object",
    required: ["orderId"],
    additionalProperties: false,
    properties: { orderId: { type: "string" } },
  },
  requiredGrants: ["orders:read"],
  requiresApproval: false,
  execute: async ({ orderId }, ctx) => ({ orderId, status: "shipped" }),
};
```

| Field | Purpose |
|---|---|
| `name`, `description`, `inputSchema` | Model-facing definition. Required. |
| `execute(args, ctx)` | Implementation; return a JSON-serializable value. |
| `outputSchema` | Optional output validation. |
| `risk` | `read`, `write`, `destructive`, `external`, `financial`, or `admin`. Used by approval policy. |
| `requiresApproval` | Boolean or predicate over `(args, identity)`. |
| `requiredGrants` | Identity grants required to call the tool. |
| `timeoutMs`, `retry` | Per-tool timeout and retry policy. |
| `idempotencyKey` | Stable key for durable execution. |
| `parallelSafe` | Allows concurrent execution within a turn. |
| `source`, `displayName`, `annotations` | Approval UI metadata. |

`ToolExecutionContext` exposes `runId`, `turn`, `identity`, `signal`, `delegate`, `deps`, `metadata`, `registerTools`, and `onEvent`.

## Run input and outcome

```ts
const outcome = await runtime.run(agent, {
  runId: "run-123",        // optional; generated when omitted
  threadId: "thread-1",    // optional
  prompt: "Hello",         // or provide `messages`
  metadata: { userId: "u1" },
});
```

| Outcome status | Meaning |
|---|---|
| `Completed` | Terminal success. Includes `output`, `finishReason`, `counters`, `state`, optional `citations`. |
| `Waiting` | Suspended on one or more `pendingApprovals`. Resume with `approvalDecision` and the returned `state`. |
| `Paused` | Suspended by a limit or crash (`reason`). Resume with the returned `state`. |
| `Handoff` | The run handed off to another agent (`toAgentId`, `context`). |
| `Failed` | Error outcome with `error.code`, `error.message`, `error.retryable`. |
| `Cancelled` | Cancelled run with a `reason`. |

Every outcome includes `runId`, `counters`, and the current `state`. Counters track turns, tool calls, tokens, cached tokens, and cost.

## Events

`RunEvent` is a discriminated union. Every emitted event is stamped with
`schemaVersion` (`EVENT_SCHEMA_VERSION`, currently `1`). Within a version,
changes are additive only (new optional fields/variants); removing or
renaming fields/variants bumps the version. If you persist events, record
the version alongside them.

Commonly consumed events:

| Event | Payload |
|---|---|
| `run.started` | `runId`, `agentId` |
| `state.transition` | `from`, `to`, `turn` |
| `text.delta` | `delta` (streaming model text) |
| `reasoning.delta` | `delta` (provider reasoning, when available) |
| `model.started` | `callId`, `provider`, `requestedModel`, `attempt`, `timestampMs` |
| `model.completed` | `callId`, `provider`, `requestedModel`, `servedModel`, `latencyMs`, `finishReason`, `usage { inputTokens, outputTokens, cachedTokens, reasoningTokens }`, `costUsd`, `costSource`, `retryCount`, `timestampMs` |
| `model.failed` | `callId`, `provider`, `requestedModel`, `attempt`, `retryable`, `errorCode`, `latencyMs`, `timestampMs` |
| `tool.requested` | `callId`, `toolName`, `arguments`, `toolSource`, optional `mcpServerName` / `mcpToolName` |
| `tool.started` | `callId`, `toolName`, `attempt`, `timestampMs`, `toolSource`, optional `mcpServerName` / `mcpToolName` |
| `tool.completed` | `callId`, `toolName`, `result`, `isError`, `latencyMs`, `toolSource`, optional `mcpServerName` / `mcpToolName` |
| `tool.denied` | `toolName`, `reason`, `toolSource`, `latencyMs` only when an invocation had started |
| `run.waiting` | `pendingApprovals` |
| `run.completed` | `output`, `finishReason`, `counters` |
| `run.failed` | `code`, `message`, `counters` |
| `run.cancelled` | `reason`, `counters` |

The full union also covers step, turn, message, retry, timeout, steering, follow-up, catalog/search, session, handoff, and compaction events.

### Tool execution boundary

`tool.requested` only proves intent: it is emitted before authorization and
approval. `tool.started` is the execution-start signal. It is emitted
immediately before each real `ToolDefinition.execute` invocation, after
authorization, approval policy, approval wait and `beforeTool` hooks have all
cleared the call. It carries `runId`, `turn`, `callId`, `toolName`, `attempt`,
`timestampMs` and safe provenance (`toolSource`, optional `mcpServerName` /
`mcpToolName`); it never carries arguments, outputs or reasoning.

Consumers can rely on:

- A denied, unauthorized, skipped (`maxToolCalls`, steering), cache-repeated
  or approval-waiting call never emits `tool.started`.
- Each real invocation emits exactly one `tool.started`. Parallel calls each
  get their own event per `callId`, even for the same tool name.
- `attempt` starts at 1 and increments for every retry after `tool.retried`;
  a resumed run that actually invokes the tool again starts a fresh attempt
  sequence under the same `callId`.
- A call replayed from a durable journal or cache produces no `tool.started`.
- `tool.completed`/`tool.timed_out`/`tool.denied` `latencyMs` is measured from
  the matching `tool.started`, so approval waits and retry delays are excluded.
  When no invocation started, `latencyMs` is absent — do not fabricate a
  duration from `tool.requested`.

## Model adapters

| Factory | Use |
|---|---|
| `createProviderModelAdapter({ provider, apiKey, baseUrl?, headers? })` | Built-in presets. Provider ids include `openai`, `openai-responses`, `openrouter`, `anthropic`, `google`, `google-openai`, `deepseek`, `groq`, and the `opencode` variants. |
| `createOpenAICompatibleFetchAdapter({ baseUrl, apiKey })` | Any OpenAI chat-completions-compatible endpoint. |
| `createOpenAIResponsesFetchAdapter` | OpenAI Responses API. |
| `createAnthropicFetchAdapter` | Anthropic Messages API. |
| `createGoogleGeminiFetchAdapter` | Google Gemini API. |
| `createMultiProviderModelAdapter({ providers, ... })` | Route requests across providers by `model.provider`. |
| `createScriptedModelAdapter(turns)` | Deterministic tests and offline examples. |

`listModelProviderPresets()` and `getModelProviderPreset(id)` expose the built-in catalog. A `ModelProviderPort` is any object with `generate(request, options)` (and optional `id`, `capabilities`, `pricing`), so custom providers can be plugged in directly.

## Execution adapters

| Adapter | Behavior |
|---|---|
| `createLocalExecutionAdapter({ onApproval? })` | Executes steps in-process. Without `onApproval`, approval waits suspend and return `Waiting`. No crash recovery. |
| `createReplayTestAdapter({ initialApprovals?, crashBeforeCommitAtOpId?, crashAfterCommitAtOpId? })` | Journals steps and replays them for deterministic crash/recovery tests. |
| `DurableExecutionAdapter` from `@kasitek/execution-client` | Persists committed steps in KasiTek Execution and resumes with the same `runId`. Separate package and engine. |

`ApprovalSuspensionSignal` is the error used to suspend a run when no approval decision is available. Hosts do not normally throw it themselves.

## Other adapters and helpers

| Area | Exports |
|---|---|
| Memory / knowledge | `createInMemoryMemoryAdapter`, `createInMemoryKnowledgeAdapter` |
| MCP | `createMcpToolAdapter` |
| Telemetry | `createOpenTelemetrySink` |
| Sessions | `createA2AAgentSessionPort`, `createLocalAgentSessionPort`, `InMemoryAgentSessionStore`; file-backed stores `FileAgentSessionStore` and `FileSessionRouteStore` from `@kasitek/runtime/adapters/session-file` |
| Delegation / handoff | `createDelegationTool`, `createHandoffTool`, `createSessionTools`, `createRememberTool`, `createAskParentTool`, `createKnowledgeSearchTool`, `createToolSearchTool` |
| Policy | `createSecretRedactor`, `DEFAULT_CREDENTIAL_PATTERNS`, approval policy helpers |
| Contracts | `createInitialRunState`, `migrateRunState`, `toPublicRunEvent`, `toPublicRunEvents`, `waitForSessions`, `projectSessionTree` |

## Errors

Errors are exported from `@kasitek/runtime/contracts` and the package root. The most relevant are `TerminalRunError` (non-retryable run failure), `StateTransitionError` (invalid lifecycle transition), and `ApprovalSuspensionSignal` (internal suspension signal). Runtime-level terminal errors are reported as `Failed` outcomes with a `code`, `message`, and `retryable` flag; ordinary tool failures are returned to the model as tool results.

Every code the runtime can emit is listed in `ERROR_CODE_REGISTRY` (exported from the package root and `@kasitek/runtime/contracts`), with its default `retryable` flag, meaning, and the version it appeared in. Lookup helper: `getErrorCodeInfo(code)`. Policy: codes are never reused for a different meaning or removed within a major line; additions are safe in minor releases.

## Versioning

The package follows semantic versioning. While the major version is `0`, minor releases may include breaking API changes. Pin an exact version in production:

```json
{ "dependencies": { "@kasitek/runtime": "0.1.0" } }
```
