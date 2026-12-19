# Concepts and contracts

> Status: current · validated against the implementation and tests in this repository.

| Concept | Meaning |
|---|---|
| Agent definition | Instructions, model selection, capabilities and policy |
| Run | One logical execution of a definition against input |
| Strategy | Rules for choosing and sequencing agent operations |
| Step | A logical operation with a stable identity |
| Tool call | Model-requested invocation with arguments and call ID |
| Capability | Host-provided resource accessed through a scoped interface |
| Context | Bounded input assembled for one inference |
| Outcome | Completed, failed, cancelled or suspended logical result (`RunOutcome`) |
| Execution adapter | Wraps model/tool operations in local or replayable execution semantics (`createLocalExecutionAdapter`, `createReplayTestAdapter`) |

Public contracts distinguish logical run identity from execution attempt identity (`runId` vs step/attempt identity). Stable operation IDs (`op_id`) survive backend recovery; model tool-call IDs correlate results within the model protocol. Serializable state is versioned (`RunState.schemaVersion: 2`, migrated with `migrateRunState`), errors are typed in `src/contracts/errors.ts`, and event semantics are defined in `src/contracts/events.ts` (validated by `test/event-schema-version.test.ts` and `test/deterministic-source.test.ts`).

[Documentation index](../README.md)
