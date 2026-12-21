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
