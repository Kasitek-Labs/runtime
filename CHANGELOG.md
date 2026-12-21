# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added
- First-class per-model-call events (`model.started`, `model.completed`, `model.failed`) with served model, usage, cost provenance and retry counts; tool events now include latency and MCP/subagent provenance; `ModelCallObserver` lets provider wrappers report each real upstream attempt. Missing provider usage is marked explicitly as unavailable instead of inferred.

### Changed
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
