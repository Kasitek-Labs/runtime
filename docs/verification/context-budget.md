# Context budget verification

Use Node 24 and sibling checkouts of runtime, agents, kastek and evals. Run both comparisons against the runtime distribution installed in Agent Server. The first comparison is search-only. The second runs a scripted model, carries the previous transcript and loaded names into each new turn and records which tools reached the model.

## Baseline before integration

The browser fixture uses a local MCP server with 135 synthetic operations, the packaged OpenAI-compatible adapter and the Cloud request sanitizer. It invokes no external provider. With the pre-budget runtime the first two requests measured 216 and 8,995 estimated input tokens. Cloud rejected the third with INPUT_TOO_LARGE. The read never ran. The synthetic prompt and sizes differ from the production incident.

| Fixture | Baseline | Acceptance gate |
| --- | --- | --- |
| discovery-v1, 1,000 tools and 100 queries | 95 first, 95 in top three, 3.33 ms p95 | At least 95 in each, p95 under 50 ms |
| 50 turns across 1,000 tools | 50 reads, 150 calls, 49 turns with stale schemas, peak 20 dynamic tools, 10,905 estimated dynamic tokens, 13 ms p95 | 50 correct reads, 150 calls or fewer, zero stale turns, peak one exact-match tool, p95 under 100 ms |
| Browser, 16k route | Rejected before ListProjects | One correct read, no rejected requests, result grounded in tool response, follow-up succeeds after reload |

Latency targets cover local CPU work only. Rerun on an idle host if machine contention affects timings. The dynamic token estimate uses the serialized active MCP array divided by four. Cloud's independent normalized estimate is authoritative for the browser test. Scripted tests establish request safety and retrieval behavior. Live quality trials require a controlled provider and read-only test workspace.

## Post-integration verification

Verified on 2026-12-22 with Node 24.22.3 and pnpm 10.30.1. All checks below used deterministic synthetic fixtures and no external provider or workspace data. The runtime package was built from committed runtime `4e938b6` plus `6326099`, packed as `@kasitek/runtime@0.1.0` (`sha256 fcb577dea0629abaf1e312a1d419c807b220501ef01b9c84d7916af8d8cd294f`), and installed into Agent Server by `8c151ab`. Agent Server integration commits are `bbb35a2` and `88f0a31`; Nexus/Cloud/Spectra integration commits are `f18272da4`, `bfe01f0ef` and `6f20b9bcd`; deterministic evals fixtures are `b4386e6`.

| Fixture | Baseline | After | Gate |
| --- | --- | --- | --- |
| discovery-v1, 1,000 tools and 100 queries | 95 first, 95 top three, 3.33 ms p95 | **100** first, **100** top three, **2.53 ms** p95 | Pass |
| 50 turns across 1,000 tools | 49 stale turns, peak 20 dynamic tools, 10,905 schema tokens | **0** stale turns, peak **1** exact-match tool, **546** peak schema tokens, 150 calls, 30 ms p95 | Pass |
| Browser, Nexus Default 16k route | Rejected before ListProjects | **0** rejected requests, **1** `mcp_linear__ListProjects` call, requests `[258, 1046, 3175, 3246]` tokens, answer `Found Project Juniper`, follow-up after reload preserved context (5 measurements, all ≤ 16,000) | Pass |

Additional verification:

- Runtime clean worktree: `pnpm verify` passed — typecheck, build, 31 test files /**258 tests**, boundary check (62 files), examples, create-template check and packed-artifact verification.
- Runtime 1M-token compaction benchmark: 2,000 fixture messages compacted from 1,023,900 to 494,497 input tokens, 494,503 final estimate, p95 92.29 ms.
- Agent Server: typecheck and focused **112 tests** passed (managed limits, managed inference, ATIF budgets, resilience, server MCP discovery/approval resume).
- Cloud API: typecheck and `pnpm test` passed (**34 passed**, 2 Postgres-only skipped), including versioned constraint discovery and over-budget rejection.
- Cloud web: typecheck and `pnpm test` passed (**49 tests**), including budget display and recovery.
- Spectra trajectory tests: **4 passed**, including budget metrics and response-only evidence.
- Eval suite `suites/context-budget/context-budget.yaml`: validated successfully (3 tasks).

Not run in this deterministic verification: live-model quality trials and an authorized read-only Linear workspace smoke test. Those remain separate rollout checks as required by the plan.

## Commands from the workspace root

Use a disposable database. The browser fixture resets its database on startup. Never supply a preview or production URL.

```sh
node runtime/scripts/bench-discovery.mjs agents/node_modules/@kasitek/runtime/dist/index.js
(cd evals && node scripts/bench-context-budget.mjs ../agents/node_modules/@kasitek/runtime/dist/index.js)
(cd evals && node packages/cli/dist/cli.js validate suites/context-budget/context-budget.yaml)
(cd kastek/products/cloud/web && CHAT_E2E_DATABASE_URL="${DISPOSABLE_DATABASE_URL:?}" node --test --test-name-pattern='135 MCP' tests/browser/chat.browser.test.mjs)
```

For historical builds append `--baseline` to the 50-turn script to record stale-schema counts without asserting the new behavior. The browser regression is expected to fail on historical builds.
