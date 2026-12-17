# Managed memory recall and replay boundary

The runtime keeps the legacy `MemoryPort` behavior unchanged. Managed memory is an explicit opt-in path separate from knowledge retrieval, designed for the KasiTek Memory package and Agents bindings (Stage D / MEM-18 and MEM-19).

## Port and policy

A host supplies a `ManagedMemoryPort` on `createAgentRuntime({ managedMemory })` or per run, and enables it on an agent with a policy:

```ts
const agent: AgentDefinition = {
  id: "dispatcher",
  instructions: "...",
  model: { model: "..." },
  managedMemory: {
    enabled: true,
    mode: "once-per-input", // or "every-turn"
    limit: 5,
    maxTokens: 400,          // bounded per-invocation formatter budget
    required: false,         // true => fail the run on outage
  },
};
```

The port separates two operations:

- `retrieve(query)` selects scoped references and returns `{ id, forMessageId, references, estimatedTokens?, truncated?, budgetTokens?, limit? }`. Each reference carries only `recordId`, `category`, `key`, `generation`, `revision` plus budget metadata. Raw values are rejected/stripped by the runtime.
- `resolve(query)` is called freshly at the uncommitted model-call boundary with those references. It rechecks current authorization/head revision and returns resolved entry text only for references that are still live; stale, forgotten, revoked or corrected references are dropped.

Omitting `managedMemory` from an agent preserves legacy `MemoryPort` retrieval and final-output writes. When `managedMemory` is configured, legacy memory read/write is bypassed: disabled (`enabled: false`) performs neither read nor write. The managed path never automatically writes final output.

## Knowledge separation and failure behavior

Managed recall runs independently of `retrieval.mode`. With knowledge in `"tool"` mode, a managed preference is still injected while knowledge is not fetched automatically; the model must call the knowledge tool.

- Optional (`required: false`, default) retrieval or resolution failures omit the block and emit a redacted `context.managed_memory_failed` event.
- Required (`required: true`) failures fail the run with `MANAGED_MEMORY_UNAVAILABLE` before invoking the model for resolution failures.
- Missing or unavailable ports behave as outages. Events contain only counts, phases, safe reason codes and required flags — never values, query text or raw provider exceptions.

## Bounded formatting and privacy

Resolved entries are formatted into a `<managed_memory>` reference-data block by `formatManagedMemoryBlock` within `maxTokens` estimated tokens (complete entries only; oversized entries are skipped; text is clipped and closing tags escaped). The block is injected into a cloned model-request message list before the originating user message, after compaction and hooks. It is never written to `RunState`, enrichments, model-step `stateSnapshot`, retrieval journal results or compaction input.

## Replay contract

- Managed retrieval is an execution step (`kind: "retrieval"`) whose op id is `${runId}:managed-memory:${messageId}:${hash}` (plus `:t${turn}` in `every-turn` mode). Its journaled result contains only sanitized references and budget metadata, persisted in `RunState.managedMemoryRetrievals`.
- On recovery, a committed retrieval step replays the same references without calling the store again. A new retrieval for a new user turn selects the correction.
- Resolution happens inside the model execution-step callback, so it runs only when the model step is uncommitted. Replaying a committed model step returns the journaled response without invoking the model or resolver again.
- If access is revoked or a record is forgotten/corrected before an uncommitted model call, the fresh resolver omits that reference; the model never receives the old value.
- `RunState` migration rejects value-like keys (`value`, `values`, `content`, `text`, `resolved`) in durable managed retrieval records/references.

## Verification

`test/managed-memory.test.ts` covers knowledge tool mode, disabled/unconfigured no-op behavior, optional/required outages, formatter bounds, transient canary delivery, absence from state/snapshots/journal/compaction inputs, crash-after-retrieval recovery with forgotten data, committed model replay without extra calls, revision correction and raw-value smuggling rejection.
