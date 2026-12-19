# Dependency rules

> Status: current · validated against the implementation and tests in this repository.

The public API composes a core and chosen adapters. Domain types and ports form the lowest-level dependency. Core logic imports contracts, never concrete provider SDKs, database clients or platform modules. Adapters implement contracts and may depend on external libraries.

## Enforcement
`pnpm check:boundaries` (`scripts/check-boundaries.mjs`) enforces the allowed layer graph in CI and locally: `contracts` imports only `contracts`; `context` and `policy` may import `contracts`; `core` may import `contracts`, `context` and `policy`; `adapters` may import `contracts`; `node` may import `contracts`; `composition` wires `core`, `context`, `policy` and `adapters`; the root `src/index.ts` re-exports public entry points. The check also rejects cycles, forbidden `Bun.*` usage and hidden globals, and `test/boundaries.test.ts` asserts the public package exports match the intended entry points.

Actual source layers: `src/contracts/`, `src/context/`, `src/policy/`, `src/core/` (coordinator, loop strategy, action executor, delegation, sessions, managed memory, typed steps), `src/adapters/` (execution, model, memory, tool, telemetry, session), `src/node/` (file-backed session stores), `src/composition/` and `src/index.ts`. Keep test doubles behind the same interfaces used in production; avoid exposing provider-specific types in public contracts unless deliberately versioned.

## Diagram

![Dependency rules](../diagrams/06-dependencies.svg)

[Editable Mermaid source](../diagrams/06-dependencies.mmd) · [Documentation index](../README.md)
