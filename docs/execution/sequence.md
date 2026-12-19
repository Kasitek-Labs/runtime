# Request journey

> Status: current · validated against the implementation and tests in this repository.

Example: “Do you have platters for eight people?” The host passes a support agent definition and input. The runtime assembles context and offers the authorized menu lookup tool. The first inference asks for `lookup_menu(8)`. The executor validates the request and invokes the host integration; the result is appended with its call ID. A second model turn produces the answer, which is returned to the host.

The execution adapter may wrap both model and tool operations. With a durable backend it may return a recorded result after recovery; the model must not be called again for an already committed operation unless the contract explicitly permits it. Streaming deltas and final committed results are different signals.

## Verification
`test/replay-and-approvals.test.ts`, `test/coordinator-and-streaming.test.ts` and `test/delegation-and-strategy.test.ts` use scripted model and tool fixtures to assert exact turn traces, call IDs, permission decisions, final outputs, replay behavior and operation counts.

## Diagram

![Request journey](../diagrams/04-sequence.svg)

[Editable Mermaid source](../diagrams/04-sequence.mmd) · [Documentation index](../README.md)
