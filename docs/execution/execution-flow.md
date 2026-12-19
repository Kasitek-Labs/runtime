# Execution flow

> Status: current · validated against the implementation and tests in this repository.

1. Accept the input, definition and execution context; validate the configuration and establish limits.
2. Restore state if a backend provides it; otherwise initialize messages and counters.
3. Build context from instructions, conversation state, authorized tools and permitted retrieval results.
4. Invoke the selected model through the execution adapter. Interpret normalized output.
5. If the model requests actions, validate arguments and grants, execute allowed actions, and append correlated results. Return to context assembly.
6. If a final output is produced, validate it and return. Cancellation, budget exhaustion or terminal failures stop the run.

Recoverable tool errors may become structured results rather than fatal failures. Do not blindly retry external effects. Limits must be checked before scheduling expensive operations and across parallel branches.

## Diagram

![Execution flow](../diagrams/03-flow.svg)

[Editable Mermaid source](../diagrams/03-flow.mmd) · [Documentation index](../README.md)
