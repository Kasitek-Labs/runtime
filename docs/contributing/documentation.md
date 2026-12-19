# Contributor guide to the architecture

> Status: current · validated against the implementation and tests in this repository.

Begin with system context and components, then read the primary execution journey. Read the relevant lifecycle, security and dependency/data ownership pages before changing a module. Use diagrams as a map, not a substitute for tests or code.

## Documentation changes
- Keep one question per diagram and label arrows with their meaning.
- Update Markdown and diagram source in the same PR when a contract changes. SVG is a rendered presentation asset; Mermaid is an editable conceptual source and may have a different layout.
- Mark proposals and unresolved decisions explicitly. Link implementation and test evidence once available.
- Add or update an ADR for significant trade-offs. Include reproducible benchmark evidence for performance claims.

Setup and checks: `pnpm install`, `pnpm build`, `pnpm test`, `pnpm verify`; diagram and example commands are documented in the [quickstart](../guides/quickstart.md) and root [README](../../README.md). Keep links relative and check them before review; the documentation index is [docs/README.md](../README.md).

[Documentation index](../README.md)
