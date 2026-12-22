# Concurrency and recovery

> Status: current · validated against the implementation and tests in this repository.

Parallelize independent authorized tool calls only when the strategy and provider protocol permit it. Preserve deterministic result correlation and define whether partial results are retained on failure. Use bounded concurrency, deadlines and cancellation propagation; shared budget accounting must not allow concurrent overspend.

A local adapter has no durable recovery promise. A durable adapter must define operation identity, result recording, suspension and resume behavior. An external side effect can occur before its result is recorded; use stable idempotency keys or an explicit uncertain-outcome policy rather than assuming exactly-once effects.

Covered by `test/steering-and-parallel.test.ts`, `test/v02-reconciliation.test.ts`, `test/replay-and-approvals.test.ts`, `test/tool-started-events.test.ts` and `test/delegation-and-strategy.test.ts` (parallel completion order, parent cancellation, child failure, replay of committed steps, execution-start events and cached backend results). The local adapter provides no durable recovery; durable adapters own operation identity, result recording, suspension and resume.

[Documentation index](../README.md)
