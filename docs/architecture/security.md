# Security and trust

> Status: current · validated against the implementation and tests in this repository.

The model is not an authorization principal. Every tool invocation, retrieval and delegation must be constrained by host-supplied identity and grants. A child run receives only explicitly delegated authority, never the parent’s full credential set by default.

Validate tool arguments and results, prevent credential leakage in prompts or traces, and apply resource limits at action boundaries. Tool results are capped at ingestion and optionally validated against an output schema. Retrieved material is wrapped as untrusted reference data with provenance; it is never treated as instructions. Budget limits wrap up or pause internally and must not expose raw limit errors to end users. Host-controlled sandbox and network policies are required for untrusted executable tools; the TypeScript package alone is not a security sandbox.

Test cross-tenant retrieval, prompt injection requesting forbidden actions, forged tool IDs, over-budget parallel calls, tool-result truncation, and secret redaction. Document the threat model and residual risks before claiming security guarantees.

[Documentation index](../README.md)
