# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added
- Optional `ModelConfig.reasoningEffort` / `ModelRequest.reasoningEffort` propagation to provider requests: OpenAI Chat Completions (`reasoning_effort`), OpenAI Responses (`reasoning.effort`), Anthropic Messages (`output_config.effort`), and Google Gemini (`generationConfig.thinkingConfig.thinkingLevel`). Omission remains the provider/model default.
- Opt-in `AgentDefinition.conversationalToolResults` chat presentation: successful single-text MCP responses reach the model as plain text and oversized results use one bounded preview formatter across recording, compaction and request trimming. Events, artifacts, caches, approvals, structured/error results and the default runtime contract are unchanged.
- `tool.started` execution-start event (issue #145) with `runId`, `turn`, `callId`, `toolName`, `attempt`, `timestampMs` and safe tool provenance, emitted immediately before each real tool invocation after authorization, approval and `beforeTool` hooks. Denied, skipped and approval-waiting calls never emit it; retries and resumed runs emit one event per invocation. Tool `latencyMs` is now measured from the actual invocation start.
- Per-model-call request planning against every known route limit: `ModelConfig`/`ModelCapabilities` gain `maxInputTokens`, `maxRequestBytes`, `maxTools`, `maxMessages` and versioned `inputAccounting: "nexus-v1"` (exact KasiTek Cloud parity). The stricter of model config and provider capabilities wins; a larger model window never raises a gateway cap.
- `context.budget` diagnostic event (version 1) with numeric `limit`, `estimatedInputTokens`, `toolTokens`, `activeTools`, `evictedTools`, limit source, accounting, request bytes, candidate/evicted names and reasons. Payloads carry counts only.
- `ContextBudgetExceededError` (`CONTEXT_BUDGET_EXCEEDED`) when required content cannot fit; the request is never dispatched. Confirmed `INPUT_TOO_LARGE` rejections rebuild at most once, smaller, before any streamed output.
- Deterministic BM25 tool discovery (`rankToolCatalog`) that separates authorized candidates from the active set: compact provider groups for broad queries, exact/high-confidence activation only, and discovered/active/skipped reasons.
- Model-facing schema projection (`projectToolSchema`, `toolSchemaDigest`, versioned cache) that removes only safe annotations; execution, approvals and validation keep the original schema.
- First-class per-model-call events (`model.started`, `model.completed`, `model.failed`) with served model, usage, cost provenance and retry counts; tool events now include latency and MCP/subagent provenance; `ModelCallObserver` lets provider wrappers report each real upstream attempt. Missing provider usage is marked explicitly as unavailable instead of inferred.

### Changed
- Release workflow now validates the release tag, Runtime/scaffolder package names and versions, template dependency and dated changelog entry; resolves manual retries to an explicit existing tag commit; gates on successful CI for that exact commit; packs and verifies both the Runtime and scaffolder tarballs once for npm and GitHub release artifacts; validates registry name/version/integrity; and waits for `publish-npm` before publishing the scaffolder. Release rehearsal, retry and manual Agents vendor-update procedures are documented in `docs/release.md`.
- Anthropic adapter no longer invents a 1024-token output ceiling; it uses an explicit request limit or the model's advertised output capability, falling back to the Anthropic preset when used directly.
- Provider length stops are preserved as `run.completed`/`Completed` `finishReason: "max_tokens"` instead of being reported as a normal stop or budget wrap-up.
- The Responses API streaming adapter also recognises `response.incomplete` as a length finish.
- Public events now carry `schemaVersion` (`EVENT_SCHEMA_VERSION`, currently 1). Additive within a version; breaking shape changes bump the version.
- Error codes are registered in `ERROR_CODE_REGISTRY` with retryable flags and a stability policy (never reused/removed within a major line).

### Deprecated
- `AgentDefinition.compaction` and `CompactionConfig` — use `AgentDefinition.context` (`ContextPolicy`). Scheduled for removal in 1.0.0.
- `RunLimits.maxCallsPerTool` — no longer enforced (loop protection uses repeated-call fingerprints). Removal in 1.0.0.
- `RunLimits.contextMaxTokens` — use `context.contextWindow` / `context.overrideTokens`. Removal in 1.0.0.

### Experimental
- A2A session transport (`A2AAgentSessionPort`), file-backed session stores, and the replay test adapter are marked `@experimental`; their wire/on-disk formats may change in minor releases.

## [0.1.0] - 2026-12-09

### Added
- First public open-source release of **KasiTek Runtime** (`Kasitek-Labs/runtime`) under Apache-2.0.
- Zero-dependency ESM TypeScript runtime (`@kasitek/runtime`) with explicit contracts, policy and budget enforcement, approvals, context management, multi-agent delegation/sessions, and pluggable execution, model, memory, MCP, and telemetry adapters.
- Automated CI and tag-triggered release workflow with tarball checksums and npm provenance publishing.

[Unreleased]: https://github.com/Kasitek-Labs/runtime/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/Kasitek-Labs/runtime/releases/tag/v0.1.0
