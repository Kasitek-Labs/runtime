# Verification

> Status: current · validated against the implementation and tests in this repository.

## Test pyramid
- Unit: domain rules and transitions with deterministic fixtures.
- Integration: actual adapters, persistence or protocol boundaries.
- End-to-end: a minimal Agent Server deployment using the runtime and engine.
- Fault injection: restart, disconnect, duplicate delivery and overload.
- Security: adversarial inputs, denied access and resource limits.

A change is complete when its contract, tests, documentation and known limitations agree. A failing correctness or security invariant blocks performance claims.

## Repository checks
`pnpm verify` runs `pnpm check:boundaries`, `pnpm typecheck`, `pnpm build`, `pnpm test` (26 Vitest files covering coordinator/streaming, lifecycle/policy, context budgets/compaction, managed memory, adapters, replay/approvals, multi-agent sessions, telemetry/redaction and boundaries), `pnpm verify:examples` (streaming, tools-and-approvals, multi-agent), `pnpm verify:create` (template scaffold) and `pnpm pack:verify` (packed tarball consumed outside the workspace).

[Context budget acceptance gates and replay instructions](context-budget.md)

[Documentation index](../README.md)
