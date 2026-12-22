# Context budgets and scalable tool discovery

**Status** — Implementation and deterministic verification complete locally. Check off an item only when it links to its test or verification evidence; rollout items that require upstream merge, deployment or live rewards remain open. The runtime owns request planning. Agent Server, Cloud, Nexus and Spectra own their integrations.

**Invariant** — Each prepared request must fit all known route limits. The 16k case is a regression fixture. Extend the existing context policy, assembly, enrichment and compaction modules.

**Release outcome** — Lina can list Linear projects through Nexus Default with the existing 16,000 estimated input token limit. Adding integrations or continuing a long chat does not force unrelated schemas into every request. Standalone SDK users and self-hosted agents get the same runtime behavior.

## Evidence and design decisions

In the failed run, two searches selected eight Linear schemas each. The runtime assumed a 32,000-token context window. It compacted message history from 6,314 estimated tokens to 67, then estimated 15,970 for the request. Cloud measured 16,076 and returned HTTP 413. On a separate replay through the Cloud estimator, the 16 schemas added about 14,726 tokens. ListProjects alone added about 1,235. These figures are estimates from that catalogue snapshot, not universal thresholds.

| Decision | Reason |
| --- | --- |
| Plan each model call against a shared input budget | Instructions, history, schemas, tool results, retrieval and memory compete for the same space. |
| Separate searchable, authorized, and currently callable tools | Discovery must not automatically insert every result into the prompt or grant execution rights. |
| Automatically expose high-confidence matches and offer exact selection | Broad queries stay cheap. Specific queries need no mandatory extra model turn. |
| Retain canonical definitions on the execution side | Model-facing optimizations must preserve argument validation, approval and policy semantics. |
| Measure the final provider request before dispatch | Runtime estimates and gateway accounting can disagree even when configured limits match. |

Reference designs include [OpenAI deferred namespaces](https://developers.openai.com/api/docs/guides/tools-tool-search), [Codex metadata search](https://github.com/openai/codex/blob/main/codex-rs/core/src/tools/handlers/tool_search_spec.rs) and [Anthropic tool references](https://platform.claude.com/docs/en/agents-and-tools/tool-use/tool-search-tool). The budget, eviction and recovery policies below are KasiTek design choices.

## Stage 1 — Reproduce the failure and establish a hard request boundary

### 1.1 Capture the regression before changing behavior · runtime, agents, kastek

- [x] Build a sanitized, versioned 135-tool fixture or equivalent synthetic schemas with matching size distribution, names and distractors. Exclude credentials, account identifiers, customer content and live endpoints.
- [x] Script the model to search for `linear`, then `list projects linear workspace`, call `mcp_linear__ListProjects` and summarize a stubbed read result. Record each outbound request through the actual adapter and Cloud sanitizer.
- [x] Demonstrate the old failure at 16,000. Capture selected names, sizes by component, history retained and model attempts. Separately reproduce the estimator disagreement with a boundary fixture. Keep deterministic replay independent of a live model.
- [x] Record baseline task success, retrieval rank, input estimates, latency and model turns on the evaluation set in Stage 3 before tuning selection.

### 1.2 Define and propagate limits · kastek → agents → runtime

- [x] Add optional, versioned inference capability fields for context window, gateway input cap, output cap, tool count, request bytes and accounting method. Indicate unknown values explicitly. Keep daily quotas and run spending limits separate.
- [x] Have Cloud advertise its configured constraints on the existing managed inference discovery path. Use the same configuration source as `products/cloud/api/src/inference/upstream.ts`. Cover configuration changes and older clients.
- [x] Resolve capabilities for the actual connection and selected model in Agent Server, including overrides, fallback routes, Draft, Live and workers. Invalidate stale values on model, connection or deployment changes. For auto-routing, use the advertised route guarantees.
- [x] Extend runtime contracts and [context policy](../../src/context/policy.ts). Bound input by the minimum applicable gateway, provider and agent input caps and the model context window minus reserved output. Apply the reserve once, only to combined windows. Keep byte and count ceilings independent.
- [x] Define a conservative, observable fallback for unknown limits. Never infer a larger gateway cap from a larger model window. Test missing metadata, conflicting limits, model switches, 8k/16k/32k/128k windows and impossible output reservations.

### 1.3 Plan, serialize and validate · runtime, kastek

- [x] Introduce a per-model-call planner in the context layer. Track fixed instructions, latest user task, required tool-call/result pairs, essential tools, optional schemas, prior turns, memory, retrieval, results and safety margin. Preserve policy instructions and protocol-valid message groups.
- [x] Let unused allocations flow to other components. Use configurable soft targets for optional content. Keep hard limits independent of soft targets. Never drop the current task to make space for optional tools.
- [x] In [loop strategy](../../src/core/loop-strategy.ts), plan after model selection and step customization. Reconcile actual enrichment sizes before dispatch. Replan on each fallback and recovery attempt. Apply the same checks to auxiliary calls such as summaries and titles.
- [x] Factor provider request construction into a side-effect-free preparation step. Measure and send the same prepared payload. For Nexus Default, match Cloud's normalized messages/tools accounting exactly using versioned shared fixtures or a shared pure module. Preserve runtime dependency boundaries.
- [x] Add parity tests for formatted tool calls, escaping, Unicode, nested parameters, long descriptions, streaming, response formats, and gateway estimates of 15,999 / 16,000 / 16,001. Check request bytes and tool count independently.
- [x] If over budget, remove irrelevant schemas first, then reduce oversized results and optional retrieval/memory, then compact older atomic turns. Recalculate after each change. Do not persist speculative compaction or rewrite stored chat history.
- [x] Parse structured `INPUT_TOO_LARGE` errors. On a confirmed size rejection, refresh known limits and allow at most one smaller rebuild before any streamed output or effects. Never retry an identical oversized body, replay tools or retry unrelated 413s. Return a typed diagnostic when required content cannot fit.

**Gate 1** — Known over-limit requests never leave the adapter. Exactly-at-limit payloads agree with Cloud. A stale provider limit results in bounded recovery or a clear error. No user task, policy instruction or required call/result pair disappears.

## Stage 2 — Select tools by relevance and cost

### 2.1 Separate discovery from activation · runtime, agents

- [x] Refactor [tool search](../../src/core/tool-search.ts) so a match is a candidate. Expose compact, authorized integration/account summaries and capability groups. Keep summaries and search results bounded even for thousands of integrations.
- [x] Index tool names, actions, descriptions and argument names using deterministic BM25 ranking. Split camelCase, PascalCase, acronyms and snake_case. Prefer exact names and appropriate read/write intent. Break ties deterministically. Test ambiguous names and two accounts on the same integration.
- [x] Scope discovery by effective identity, tenant, agent, connection and policy. Invalidate cached metadata on catalogue digest, permission, account or deployment changes. Prevent hidden tool names and schema details from leaking through rankings or diagnostics.
- [x] For a provider-only query such as `linear`, return compact groups without loading unrelated schemas. For `list projects linear workspace`, rank ListProjects first and activate it if it fits. Support exact names through the existing search interface. Calibrate confidence against the baseline suite.
- [x] Update search instructions, response fields and unloaded-tool errors together. Distinguish discovered, active and skipped tools with actionable reasons. Keep existing callers compatible and ensure the next request actually exposes tools reported as active.

### 2.2 Bound the active set and session state · runtime, agents

- [x] In [run context](../../src/core/run-context.ts), separate the authorized catalogue, the active request selection and session hints. Track each provider-facing schema's measured cost, actual use, current relevance and dependencies. Keep `maxLoadedTools` as a secondary guard.
- [x] Protect required and explicitly selected tools for the relevant step. Remove unrelated, unused or stale tools first, using actual invocation recency for ties. Admit batches atomically enough to avoid promising tools that are immediately evicted.
- [x] Reconcile tool availability with execution, approvals, handoffs, concurrent calls, cancellation and checkpoint resume. Recheck authorization before execution. Preserve already-issued calls without making unrelated tools callable.
- [x] In Agent Server's executor and session transcript store, treat prior loaded names as hints on new turns. Validate old checkpoints against current grants and schema digests. Preserve exact pending dependencies for interrupted runs. Test reconnect, deployment changes, rollback and permission revocation.
- [x] Keep original schemas for validation, approvals, capability diffs and execution. Cache a separate model-facing representation by schema digest, adapter and projection version. Remove only safe annotations. Preserve property names, references, composition, enums, defaults, constraints and operational guidance.
- [x] Test a single oversized tool, required tool groups, recursive references and fields literally named `title` or `examples`. If safe projection cannot fit, return a precise limitation without silently weakening validation.
- [x] Bound tool-result previews and offer pagination or authorized retrieval for larger results. Preserve identifiers and continuation tokens. Pass remaining budgets to memory and knowledge retrieval, then verify actual returned sizes. Keep raw results out of diagnostics.

- [x] Serialize the selected set in stable order for prompt caching. Avoid changes when the relevant authorized set is unchanged.

**Gate 2** — Replay Stage 1 with the unchanged 16k cap. ListProjects is called exactly once, no mutation occurs, the answer uses its result, and the current task survives. Repeating broad searches cannot accumulate unrelated schemas. Verify the installed runtime packaged by Agent Server, not only the runtime checkout.

## Stage 3 — Verify quality, expose diagnostics and roll out

### 3.1 Prove behavior across workloads · runtime, agents, evals

- [x] Extend [catalogue tests](../../test/tool-catalog.test.ts), [budget tests](../../test/v02-context-and-budgets.test.ts), [compaction tests](../../test/compaction-and-memory.test.ts) and [adapter tests](../../test/multi-provider-adapters.test.ts). Run `pnpm check:boundaries`, `pnpm typecheck`, `pnpm test`, `pnpm build` and `pnpm bench:context`.
- [x] Repack the runtime dependency used by Agent Server, refresh its lockfile and verify the installed artifact. Run Agent Server integration tests and Cloud inference contract tests with matched and mixed component versions.
- [x] Add Spectra regression cases for 135 and 1,000+ tools, repeated broad and targeted searches, 50-turn persistent chats, large results, concurrent memory and knowledge, multiple accounts, permission changes, fallback models and small windows.
- [ ] Separate deterministic safety checks from live-model quality trials. Compare fixed prompts, catalogues and model versions against baseline. Track top-1/top-3 retrieval, completed tasks, wrong-tool calls, model turns, p95 latency, schema tokens, retained history, compactions and rejected requests. _(Deterministic baseline and post-fix metrics are recorded in [context-budget.md](../verification/context-budget.md); live-model quality trials remain pending.)_
- [x] Require zero known-cap violations, unauthorized calls, duplicate effects and broken tool pairs in deterministic cases. Require no regression in task success or top-3 recall on the fixed suite. Record acceptable latency and cost thresholds before rollout.
- [ ] Run Nexus browser → Agent Server → packaged runtime → Cloud gateway → controlled model and MCP server. Verify ListProjects, follow-up, reload and resumed history at 16k. Separately smoke-test an authorized read-only Linear workspace if available. Report simulated and live evidence separately. _(Deterministic browser replay passed; live-model/read-only Linear smoke test pending.)_

### 3.2 Make failures diagnosable · runtime, agents, Nexus, Spectra

- [x] Emit versioned events for limit source, effective budget, token breakdown, candidate and active counts, eviction reasons, final estimate, provider usage when available and recovery outcome. Keep payloads free of credentials, prompts, raw schemas and tool outputs.
- [x] Surface the breakdown in Nexus Activity and Spectra traces. Keep ordinary Chat uncluttered. Show an actionable explanation for an irreducible request. Verify tenant isolation and compatibility with older traces.
- [x] Publish a verification report with baseline comparison, failed cases, fixture versions, package versions and reproducible commands. Link it from the runtime verification docs.

### 3.3 Release in dependency order · all repositories

- [ ] Land additive Cloud capabilities and accounting fixtures first. Release runtime contracts and planning behind a configurable policy. Integrate the packaged runtime into Agent Server API and workers, then enable Nexus and Spectra diagnostics. _(Local commits complete in dependency order; upstream merge/deploy pending.)_
- [ ] Compare selections offline using deterministic replay. Pilot on Nexus Default with the existing cap, then expand to other adapters after parity and quality checks. _(Deterministic offline comparison and simulated Nexus Default pilot passed; broader rollout pending.)_
- [ ] Roll back selection independently of request validation if quality regresses. Preserve the hard gate, existing chats and readable checkpoints. Document configuration, fallback behavior, supported adapters and operator recovery. _(Configuration (`requestPlanning: "legacy"`) and rollback notes are implemented locally; production rollout verification pending.)_

**Core release** — Stages 1 and 2 require deterministic tests, packaged integration and the cross-service browser replay.

**Diagnostics and benchmark release** — Stage 3 requires the before/after evaluation and trace verification. Raising the Cloud limit, lowering a fixed result count or deleting chat history does not satisfy this gate.

## Deferred work

Evaluate semantic retrieval only if measured lexical recall is inadequate. Consider [Cloudflare-style programmatic execution](https://blog.cloudflare.com/code-mode-mcp) separately, with sandbox isolation, per-operation authorization, approvals and audit requirements. Neither is a dependency for this release.
