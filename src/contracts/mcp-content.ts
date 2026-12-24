import type { JsonValue } from "./json.js";

// Provenance lives outside the returned JSON. Only the adapter knows whether it
// selected MCP content blocks or structured data. A cloned/replayed value without
// that provenance takes the ordinary JSON path.
const contentBlocks = new WeakSet<object>();

export function markMcpContent(value: JsonValue): void {
  if (Array.isArray(value)) contentBlocks.add(value);
}

export function plainMcpText(original: JsonValue, redacted: JsonValue): string | undefined {
  if (!Array.isArray(original) || !contentBlocks.has(original)) return;
  if (!Array.isArray(redacted) || redacted.length !== 1) return;
  const block = redacted[0];
  if (!block || typeof block !== "object" || Array.isArray(block)) return;
  if (block.type === "text" && typeof block.text === "string" && Object.keys(block).length === 2) {
    return block.text;
  }
}
