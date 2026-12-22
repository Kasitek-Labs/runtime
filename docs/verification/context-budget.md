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

## Commands from the workspace root

Use a disposable database. The browser fixture resets its database on startup. Never supply a preview or production URL.

```sh
node runtime/scripts/bench-discovery.mjs agents/node_modules/@kasitek/runtime/dist/index.js
(cd evals && node scripts/bench-context-budget.mjs ../agents/node_modules/@kasitek/runtime/dist/index.js)
(cd evals && node packages/cli/dist/cli.js validate suites/context-budget/context-budget.yaml)
(cd kastek/products/cloud/web && CHAT_E2E_DATABASE_URL="${DISPOSABLE_DATABASE_URL:?}" node --test --test-name-pattern='135 MCP' tests/browser/chat.browser.test.mjs)
```

For historical builds append `--baseline` to the 50-turn script to record stale-schema counts without asserting the new behavior. The browser regression is expected to fail on historical builds.
