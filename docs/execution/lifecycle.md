# Run lifecycle

> Status: current · validated against the implementation and tests in this repository.

Logical `RunStatus` values in `src/contracts/lifecycle.ts` are `Created`, `Preparing`, `BuildingContext`, `CallingModel`, `ExecutingActions`, `Waiting`, `Paused`, `Handoff`, `Completed`, `Failed` and `Cancelled`. Terminal states (`Handoff`, `Completed`, `Failed`, `Cancelled`) have no outgoing transitions. These are not the execution engine’s queue states. A wait may release an execution slot if the selected backend supports durable suspension.

## Invariants
- A terminal result cannot be silently replaced by a late action result (`ALLOWED_TRANSITIONS` has no outgoing edges from terminal states).
- A tool result is attached to the originating call ID.
- Limits and cancellation propagate to child operations; cancellation does not undo an external effect.
- Recovery restores committed logical state using versioned data and stable operation IDs.

The complete transition table is `ALLOWED_TRANSITIONS` in `src/contracts/lifecycle.ts`; invalid transitions throw `StateTransitionError`. Active states may transition to `Cancelled` on explicit stop or budget exhaustion, and a human-approval wait may resume into `ExecutingActions` (approved) or return a structured denial to `BuildingContext`. `test/lifecycle-and-policy.test.ts` covers allowed/disallowed transitions, terminal immutability, cancellation races and retryable versus terminal errors.

## Diagram

![Run lifecycle](../diagrams/07-lifecycle.svg)

[Editable Mermaid source](../diagrams/07-lifecycle.mmd) · [Documentation index](../README.md)
