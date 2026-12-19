# System context

> Status: current · validated against the implementation and tests in this repository.

The runtime is an embeddable TypeScript library. A host application supplies a definition, run input, identity and configured capability providers. The runtime drives model interactions and returns an outcome or events. It does not expose a mandatory HTTP API or own tenant administration.

## Boundaries
- The host owns configuration, identity, credentials and persistent capability stores.
- The runtime owns agent semantics: action selection, context assembly, policy enforcement and termination.
- A local adapter can execute operations in-process. A durable adapter delegates persistence and recovery to an external execution backend.

The engine must not be required for a local run. An integration with another backend must preserve the semantics advertised by that adapter. No crash recovery guarantee is implied by installing the runtime alone.

## Diagram

![System context](../diagrams/01-context.svg)

[Editable Mermaid source](../diagrams/01-context.mmd) · [Documentation index](../README.md)
