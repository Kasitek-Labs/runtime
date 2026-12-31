# Context and data flow

> Status: Phase 2 (unreleased). Validated against the runtime implementation.

Context is assembled per model turn from instructions, conversation messages, authorized tool schemas, a per-input retrieval snapshot, and an optional persisted summary.

## Budget model

Every real model call is planned against every known route limit
(`src/context/request-planner.ts`), after model selection, `prepareStep`,
fallback routing and managed-memory resolution, and before any dispatch:

```text
W        = min(declared windows)          // context > model > capabilities
reserve  = explicit | max(maxOutput, 10% of W, 4096), capped below W
window   = W - reserve                    // applied once, model window only
input    = min(window, gateway.maxInputTokens, provider.maxInputTokens)
soft     = softTargetRatio (0.85) * input // optional content target
bytes    = min(maxRequestBytes) - byteSafetyMargin
tools    = min(maxTools);  messages = min(maxMessages) - leading system message

background = 65% of input   // maintenance/compaction trigger
compact    = 80% of input
hardCap    = 95% of input   // never send above
```

Gateway and provider input caps are input-only ceilings, so the output
reserve is not subtracted from them a second time. When limits disagree the
stricter value wins, and a larger model window never raises a gateway cap.
The host can override the window, ratios, reserve, soft target, byte margin,
recovery behavior and summarizer. It cannot disable the hard invariant.
`contextMaxTokens` remains an optional legacy absolute override.

With `inputAccounting: "nexus-v1"` the planner reproduces the KasiTek Cloud
gateway estimate (`ceil(codeUnits({ messages, tools }) / 4)`, minimum 1) over
the same normalized request the OpenAI-compatible adapter serializes, so the
planned estimate and the gateway measurement agree. Other providers use the
conservative character estimate. Request bytes are measured from the exact
prepared payload the adapter sends.

## Request planning

Planning keeps a fixed order so the current task is never sacrificed for
optional content:

1. Required schemas (declared tools, required step tools/groups) must fit
   alone; otherwise the request fails with `CONTEXT_BUDGET_EXCEEDED` and is
   never sent.
2. Optional authorized schemas are evicted least-important first (actual use
   and load recency, then name) while over the soft target, byte ceiling or
   tool-count ceiling.
3. Optional enrichment (memory/knowledge blocks) is removed.
4. Older media/reasoning, then oversized historical tool results (keeping
   identifiers, artifact refs and continuation tokens), then atomic turns
   before the latest user message are reduced or dropped.
5. Only as a last resort is the current task or another large message
   truncated − instructions and schemas are never rewritten.

Each call emits `context.budget` (numeric `limit`, `estimatedInputTokens`,
`toolTokens`, `activeTools`, `evictedTools`, plus counts, reasons and byte
sizes — never prompts, schemas or outputs). A confirmed `INPUT_TOO_LARGE`
rejection rebuilds once with a smaller limit and no replayed tools, and an
identical oversized body is never resent.

## Retrieval

Memory and knowledge are resolved **once per new user input**, journaled through the execution adapter, and stored in `RunState.enrichments`. Tool-loop turns reuse the snapshot. A follow-up or steer creates a new snapshot.

Retrieved material is inserted immediately before the triggering user message and wrapped in an untrusted `<reference_context>` block with source IDs, titles, URIs, scores, and metadata. Retrieval failure skips enrichment and emits an event unless the host marks it required.

## Compaction

Compaction is always on when a model window is known. It:

1. prunes oversized older tool outputs;
2. evicts the oldest real turns;
3. summarizes them with a configured summarizer or deterministic fallback;
4. persists a `CompactionRecord` with the message boundary and source hash;
5. retains the first user goal and recent raw turns;
6. truncates as a last resort so the request fits the hard cap.

Summaries use the `summary` role, not a synthetic user turn. The persisted record is re-applied on later turns and after resume.

## Memory writes

Memory writes are explicit policy:

- `none` — no writes;
- `final-output` — write the completed output once (default for v0.1 compatibility);
- `explicit` — only tools such as `remember` write.

## Budget outcomes

Turn, tool-call, token, cost, and duration limits are checked internally. Hitting a soft limit triggers an automatic wrap-up or a control-plane `Paused` outcome. The end user never receives `BUDGET_EXCEEDED` or a raw context-overflow error. The server may resume a paused run or render a normal product message for a commercial quota.

## Tool discovery and the active set

Discovery (`search_tools`) and activation are separate. The search tool ranks
the authorization-scoped catalogue with deterministic BM25, returns compact
candidates, and activates only the top high-confidence match (exact name or a
specific action + object query that matches every query token in the name).
Provider-only queries return compact integration groups and load nothing. The
session keeps `maxLoadedTools` as a guard, and `registerTools` only accepts a
new schema when the next request can fit it under the same soft target, so a
tool reported as active is not immediately evicted. Execution, approvals and
validation always use the canonical schema; only safe annotations (`title`,
`examples`, `$comment`, …) are removed from the model-facing projection.

## Telemetry

Each turn emits `context.usage` with the model window, usable tokens, estimated input, usage ratio, and trigger, plus `context.budget` for the planned request. Compaction, retrieval, and truncation emit their own events. Token usage and cost are recorded per turn; Provider-reported cost is preserved when present. Otherwise cost is estimated from configured model pricing, and remains unavailable when neither is provided.
