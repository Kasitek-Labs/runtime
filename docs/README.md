# Agent Runtime documentation

Reference and architecture documentation for `@kasitek/runtime` v0.1.0.

New to the runtime? Start with the [quickstart](guides/quickstart.md) and the [API reference](api/README.md). For internals, start with system context and component architecture, then the execution flow and lifecycle. The diagrams are supporting views; these pages document responsibilities, invariants, trade-offs and validation.

## Using the runtime

- [Quickstart](guides/quickstart.md)
- [API reference](api/README.md)
- [Examples](../examples/README.md)

## Architecture

- [System context](architecture/context.md)
- [Component architecture](architecture/components.md)
- [Context budgets and scalable tool discovery — implementation plan](architecture/context-budget-implementation-plan.md)
- [Dependency rules](architecture/dependencies.md)
- [Concepts and contracts](architecture/concepts.md)
- [Security and trust](architecture/security.md)

## Execution

- [Execution flow](execution/execution-flow.md)
- [Request journey](execution/sequence.md)
- [Context and data flow](execution/context.md)
- [Event stream protocol](execution/event-stream.md)
- [Run lifecycle](execution/lifecycle.md)
- [Concurrency and recovery](execution/concurrency-recovery.md)

## Verification

- [Benchmarks](benchmarks.md) — published baseline numbers, methodology, and the nightly regression gate
- [Verification](verification/test-strategy.md)

## Releasing

- [Release process, dry run, retries and Agents vendor updates](release.md)

## Decisions

- [Architecture decisions](decisions/README.md)

## Contributing

- [Contributor guide to the architecture](contributing/documentation.md)

## Diagram sources

SVG and Mermaid source pairs live in `diagrams/`. Markdown is the editable documentation source.
