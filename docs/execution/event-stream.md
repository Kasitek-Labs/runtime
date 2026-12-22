# Event stream protocol

> Status: Phase 2 (unreleased). Stable contract for server-side SSE/WebSocket projections.

The runtime emits `RunEvent` values. The server owns the public wire format; it should filter control-plane events with `toPublicRunEvent`.

## Ordering

A model turn emits:

```text
turn.started
step.started(context)
context.retrieval?           // once per user input (or every turn)
context.usage
context.compacted?
step.completed(context)
step.started(model)
message.started
model.started*
model.failed*                // retryable attempt; followed by another model.started
text.delta* | reasoning.delta* | tool_call.delta*
model.completed              // per provider request, with usage, cost provenance and retryCount
turn.completed
message.completed
step.completed(model)
step.started(tools)?         // only when tools run
tool.requested*
tool.started*
tool.completed* | tool.truncated* | tool.timed_out* | tool.denied* | tool.retried*
step.completed(tools)?
```

`model.started`, `model.completed`, and `model.failed` are emitted at the
provider request boundary. Each call attempt has its own `callId`; every
`model.started` is closed by either `model.completed` or `model.failed`.
`model.completed` reports the served model, latency, finish reason, token
usage (including optional cached and reasoning tokens), cost with
`costSource` (`provider`, `estimated`, or `unavailable`), and `retryCount`.
Tool events include `toolSource` (`builtin`, `mcp`, or `subagent`), optional
`mcpServerName`/`mcpToolName`, and `latencyMs` when measured. Latency and
MCP provenance are additive optional fields on the existing tool event
shapes.

## Tool execution start

`tool.requested` precedes authorization and approval, so it proves intent
only. `tool.started` is the additive execution-start signal introduced for
issue #145. The strategy emits it immediately before each real invocation
for every tool whose authorization, approval policy, approval wait and
`beforeTool` hook cleared it:

```text
tool.requested
approval.requested?          // when the policy asks
run.waiting?                 // run suspends; no tool.started
approval.decided?            // on resume, before execution
run.waiting?                 // still pending; no tool.started
tool.started(attempt: 1)     // one per real invocation, per callId
tool.retried(attempt: 1)?    // after a failed attempt
tool.started(attempt: 2)?    // fresh start for the retry
tool.timed_out* | tool.completed
```

Rules:

- Exactly one `tool.started` per real invocation. Parallel calls are
  independent, including repeated calls to the same tool name.
- `attempt` is 1 for the first invocation of a `callId` and increments after
  each `tool.retried`. A replay/journalled step emits no start event.
- Denied (policy or approval), unauthorized, cache-repeated, `maxToolCalls`
  skipped and steered-away calls emit no `tool.started` and no latency.
- `timestampMs` is server time from `RunSource.now()`.
- The event carries only `runId`, `turn`, `callId`, `toolName`, `attempt`,
  `timestampMs` and tool provenance — never arguments, results or reasoning.
- `latencyMs` on `tool.completed`/`tool.timed_out`/`tool.denied` is measured
  from the matching `tool.started`, so approval waits and retry delays are
  excluded from execution duration.

Covered by `test/tool-started-events.test.ts`.

## Request budget diagnostics

Each real model call emits one versioned `context.budget` event after planning
and before dispatch:

```text
context.budget   { version: 1, limit, estimatedInputTokens, toolTokens,
                   activeTools, evictedTools, limitSource, accounting,
                   requestBytes, maxRequestBytes, inputTokensBefore,
                   softTargetTokens, candidateTools, evictedToolNames,
                   evictionReasons, recovery, requiredTooLarge? }
```

- `limit` is the effective hard input-token ceiling and
  `estimatedInputTokens` the planned estimate for this exact request, under
  the same accounting the gateway applies (`nexus-v1` when advertised).
- Payloads contain counts and tool names only — never prompts, raw schemas,
  tool outputs or credentials.
- `recovery` is `rebuilt` after a confirmed `INPUT_TOO_LARGE` rebuild,
  `failed` when recovery was exhausted and `requiredTooLarge` marks an
  irreducible request.
- Existing `context.usage` and `context.compacted`/`context.maintained` events
  are unchanged.

Covered by `test/context-budget-limits.test.ts`.

## Message assembly

- `message.started` carries a stable `messageId`.
- Every `text.delta` and `reasoning.delta` for that assistant message carries the same `messageId`.
- `message.completed` carries the final content and normalized tool calls.
- Tool calls and results also appear as discrete `tool.*` events, correlated by `callId`.

## Public vs internal

`toPublicRunEvent` drops events marked `internal`:

- `run.limit_approaching`
- `run.wrapup_started`
- `run.auto_continued`
- `run.paused`

The server may still consume them for auto-resume, budget extension, or product-level messaging. They must not be rendered as raw errors.

## Persistence

`RunState.messages` carries message IDs, so a resumed or forked run keeps the same identity. Persist `RunState` with `schemaVersion: 2` and migrate v1 states with `migrateRunState`.
