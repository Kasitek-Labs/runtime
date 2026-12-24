import type { JsonObject, JsonValue, Message } from "../contracts/index.js";

type ToolMessage = Extract<Message, { role: "tool" }>;
const notice = "Only part of this result is available.";

function objectValue(value: JsonValue): JsonObject | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value : undefined;
}

/**
 * Limit a chat tool message without serializing an earlier preview into it.
 * Only Runtime sets the marker on the message, never on the tool's data.
 * References are indivisible. Let the request planner enforce its hard limit
 * rather than returning a corrupted cursor when the soft budget is tiny.
 */
export function previewToolMessage(
  message: ToolMessage,
  maxChars: number,
  artifactRef?: string,
): ToolMessage {
  const value = message.content;
  const object = objectValue(value);
  const raw = typeof value === "string" ? value : JSON.stringify(value);
  if (raw.length <= maxChars) return message;

  const previous = object?.excerpt ?? value;
  const evidence = message.runtimePreview && typeof previous === "string" && previous.startsWith(notice)
    ? previous.slice(notice.length + 1)
    : raw;
  const refs: JsonObject = {};
  for (const key of ["id", "nextCursor", "nextCursorToken", "continuationToken", "artifactRef"]) {
    const ref = object?.[key];
    if (typeof ref === "string" || typeof ref === "number") refs[key] = ref;
  }
  if (artifactRef !== undefined) refs.artifactRef = artifactRef;
  const withRefs = Object.keys(refs).length > 0;
  const format = (size: number): JsonValue => {
    // Never split a surrogate pair at the cut.
    if (size > 0 && /[\uD800-\uDBFF]/.test(evidence[size - 1]!)) size--;
    const excerpt = size ? notice + "\n" + evidence.slice(0, size) : notice;
    return withRefs ? { ...refs, excerpt } : excerpt;
  };

  let size = Math.min(evidence.length, Math.max(0, maxChars - notice.length - 1));
  if (withRefs) {
    // Include reference fields and escaping in the serialized budget.
    let low = 0;
    while (low < size) {
      const mid = Math.ceil((low + size) / 2);
      if (JSON.stringify(format(mid)).length > maxChars) size = mid - 1;
      else low = mid;
    }
  }
  return { ...message, runtimePreview: true, content: format(size) };
}
