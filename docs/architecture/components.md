# Component architecture

> Status: current · validated against the implementation and tests in this repository.

| Component | Responsibility |
|---|---|
| Run coordinator | Initialize, restore and terminate logical runs |
| Strategy | Decide the next agent step from state and model output |
| Context engine | Resolve per-input retrieval, select history, compact, and enforce the model-derived budget |
| Budget policy | Wrap up or pause internally on soft limits; never surface raw budget errors |
| Model gateway | Normalize provider responses and streaming |
| Action executor | Validate, authorize and invoke tools or child runs |
| Policy and budget | Enforce grants, limits and cancellation at action boundaries |
| Execution adapter | Wrap operations in local or durable execution semantics |

Keep cross-cutting telemetry outside agent decisions. A strategy consumes typed outcomes rather than provider-specific response objects. The coordinator must be able to stop even when a strategy wants to continue.

## Diagram

![Component architecture](../diagrams/02-components.svg)

[Editable Mermaid source](../diagrams/02-components.mmd) · [Documentation index](../README.md)
