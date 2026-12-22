/**
 * Request normalization and input accounting shared with managed gateways.
 *
 * `nexus-v1` reproduces the KasiTek Cloud gateway estimate exactly:
 * the gateway validates and narrows an OpenAI chat-completions body, then
 * estimates `ceil(JSON.stringify({ messages, tools }).length / 4)` with a
 * minimum of 1. The runtime builds the same normalized `messages`/`tools`
 * shapes here so a planned request and the gateway agree token for token.
 *
 * This module is a pure, dependency-free mirror of
 * `products/cloud/api/src/inference/upstream.ts`. Update both together and bump
 * {@link NEXUS_ACCOUNTING_VERSION} when the normalized shape changes.
 */
import { NEXUS_V1_BYTES_PER_TOKEN, type JsonSchema, type Message } from "../contracts/index.js";

export const NEXUS_ACCOUNTING_VERSION = 1;

export type WireContentPart =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string } };

export interface WireMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null | WireContentPart[];
  tool_calls?: Array<{
    id: string;
    type: "function";
    function: { name: string; arguments: string };
  }>;
  tool_call_id?: string;
  name?: string;
}

export interface WireTool {
  type: "function";
  function: { name: string; description?: string; parameters: JsonSchema };
}

export interface WireChatBody {
  model?: string;
  messages: WireMessage[];
  tools?: WireTool[];
  stream?: boolean;
  tool_choice?: "auto" | "none" | "required";
  temperature?: number;
  max_tokens?: number;
  response_format?:
    | { type: "json_object" }
    | { type: "json_schema"; json_schema: { name: string; schema: JsonSchema; strict: boolean } };
}

/**
 * Truncate by UTF-16 code units, exactly as the Cloud sanitizer does. Lone
 * surrogates are not repaired here because the gateway does not repair them.
 */
export function clipForGateway(value: string, max: number = 200_000): string {
  return value.length > max ? value.slice(0, max) : value;
}

/** Convert runtime messages to the wire `messages` array the gateway validates. */
export function toGatewayMessages(
  systemInstructions: string,
  messages: readonly Message[],
): WireMessage[] {
  const out: WireMessage[] = [{ role: "system", content: clipForGateway(systemInstructions) }];
  for (const msg of messages) {
    if (msg.role === "tool") {
      const raw = typeof msg.content === "string" ? msg.content : JSON.stringify(msg.content);
      out.push({
        role: "tool",
        tool_call_id: msg.callId.slice(0, 200),
        name: msg.toolName.slice(0, 200),
        content: clipForGateway(raw ?? "null"),
      });
    } else if (msg.role === "assistant") {
      const toolCalls = msg.toolCalls?.length
        ? msg.toolCalls.slice(0, 64).map((call) => ({
            id: call.callId.slice(0, 200),
            type: "function" as const,
            function: {
              name: call.name.slice(0, 200),
              arguments: clipForGateway(JSON.stringify(call.arguments) ?? "{}"),
            },
          }))
        : undefined;
      out.push({
        role: "assistant",
        content: msg.content ? clipForGateway(msg.content) : null,
        ...(toolCalls ? { tool_calls: toolCalls } : {}),
      });
    } else if (msg.role === "system") {
      out.push({ role: "system", content: clipForGateway(msg.content) });
    } else if (msg.role === "summary") {
      out.push({ role: "system", content: clipForGateway(`Conversation summary:\n${msg.content}`) });
    } else {
      const parts = msg.parts ?? [];
      const media = parts.filter((part) => part.type === "image" || part.type === "file");
      if (media.length > 0) {
        const content: WireContentPart[] = [];
        if (msg.content) content.push({ type: "text", text: clipForGateway(msg.content) });
        for (const part of parts) {
          if (part.type === "text") content.push({ type: "text", text: clipForGateway(part.text) });
          else if (part.type === "image" || part.type === "file") {
            content.push({ type: "image_url", image_url: { url: part.url.slice(0, 8_000) } });
          }
        }
        out.push({ role: "user", content: content.slice(0, 200) });
      } else {
        out.push({ role: "user", content: clipForGateway(msg.content) });
      }
    }
  }
  return out;
}

/**
 * Convert runtime tool schemas to the wire `tools` array the gateway validates.
 * Descriptions are clipped to 4000 code units, the same limit the gateway
 * applies before it estimates.
 */
export function toGatewayTools(
  tools: readonly { name: string; description: string; inputSchema: JsonSchema }[],
): WireTool[] {
  return tools.map((tool) => ({
    type: "function" as const,
    function: {
      name: tool.name,
      ...(tool.description ? { description: tool.description.slice(0, 4_000) } : {}),
      parameters: tool.inputSchema,
    },
  }));
}

/** `ceil(bytes / 4)` with a minimum of 1, matching the gateway estimator. */
export function estimateGatewayTokens(value: unknown): number {
  let text = "";
  try {
    text = typeof value === "string" ? value : JSON.stringify(value);
  } catch {
    text = "";
  }
  return Math.max(1, Math.ceil(text.length / NEXUS_V1_BYTES_PER_TOKEN));
}

export interface GatewayAccounting {
  accounting: "nexus-v1";
  version: typeof NEXUS_ACCOUNTING_VERSION;
  bytesPerToken: number;
  messagesBytes: number;
  toolsBytes: number;
  /** Bytes of `JSON.stringify({ messages, tools })`. */
  totalBytes: number;
  /** Identical to the Cloud gateway `estimatedInputTokens`. */
  estimatedInputTokens: number;
  toolCount: number;
  messageCount: number;
}

/**
 * Compute managed accounting for a normalized request. Call with the same
 * inputs the adapter will send so the estimate and the outbound body agree.
 */
export function accountGatewayRequest(params: {
  systemInstructions: string;
  messages: readonly Message[];
  tools: readonly { name: string; description: string; inputSchema: JsonSchema }[];
}): GatewayAccounting {
  const messages = toGatewayMessages(params.systemInstructions, params.messages);
  const tools = params.tools.length > 0 ? toGatewayTools(params.tools) : undefined;
  const normalized = { messages, ...(tools ? { tools } : {}) };
  const messagesJson = JSON.stringify(messages);
  const toolsJson = tools ? JSON.stringify(tools) : undefined;
  // The gateway stringifies the object, so separators and the `tools` key are
  // counted. Serializing the combined object keeps that overhead exact.
  const totalJson = JSON.stringify(normalized);
  return {
    accounting: "nexus-v1",
    version: NEXUS_ACCOUNTING_VERSION,
    bytesPerToken: NEXUS_V1_BYTES_PER_TOKEN,
    messagesBytes: messagesJson.length,
    toolsBytes: toolsJson ? toolsJson.length : 0,
    totalBytes: totalJson.length,
    estimatedInputTokens: estimateGatewayTokens(normalized),
    toolCount: tools ? tools.length : 0,
    messageCount: messages.length,
  };
}

function utf8Length(text: string): number {
  let bytes = 0;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && index + 1 < text.length) {
      const next = text.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        index += 1;
      } else {
        bytes += 3;
      }
    } else bytes += 3;
  }
  return bytes;
}

/** Serialized UTF-8 body size of the exact payload the adapter will send. */
export function measureRequestBytes(body: unknown): number {
  const json = JSON.stringify(body);
  return json === undefined ? 0 : utf8Length(json);
}

/** UTF-8 byte size of an already serialized request body. */
export function measureSerializedRequestBytes(serialized: string): number {
  return utf8Length(serialized);
}

export interface InputTooLargeDetails {
  limit?: number;
  estimated?: number;
  maxRequestBytes?: number;
  code: string;
  status?: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function positive(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.trunc(value)
    : undefined;
}

/**
 * Recognize a confirmed size rejection. Only HTTP 413 or a structured
 * `INPUT_TOO_LARGE` body qualifies: unrelated 413s and generic retryable
 * errors must not trigger a rebuild.
 */
const GENERIC_ERROR_CODES = new Set([
  "TERMINAL_RUN_ERROR",
  "RETRYABLE_OPERATION_ERROR",
  "RUNTIME_ERROR",
]);

function isSizeCode(value: string): boolean {
  return /(?:^|_)(?:INPUT|PAYLOAD|REQUEST|BODY|CONTEXT)_TOO_LARGE$/i.test(value.trim());
}

export function parseInputTooLarge(err: unknown): InputTooLargeDetails | undefined {
  const record = isRecord(err) ? err : undefined;
  const details = isRecord(record?.details) ? record.details : undefined;
  const statusCandidates = [record?.status, details?.status, details?.httpStatus];
  const resolvedStatus = statusCandidates.find(
    (value): value is number => typeof value === "number" && Number.isFinite(value),
  );
  const codeCandidates: unknown[] = [details?.code];
  const recordCode = record?.code;
  if (
    typeof recordCode === "string" &&
    !GENERIC_ERROR_CODES.has(recordCode.trim().toUpperCase())
  ) {
    codeCandidates.push(recordCode);
  }

  const bodies: Array<unknown> = [record?.body, details?.body, record?.message, details?.message];
  const parsedBodies: Record<string, unknown>[] = [];
  for (const body of bodies) {
    if (typeof body !== "string") continue;
    const start = body.indexOf("{");
    const end = body.lastIndexOf("}");
    if (start === -1 || end <= start) continue;
    try {
      const parsed: unknown = JSON.parse(body.slice(start, end + 1));
      if (isRecord(parsed)) parsedBodies.push(parsed);
    } catch {
      // Not JSON; a bare HTTP 413 is handled below.
    }
  }

  const codes: string[] = codeCandidates.filter(
    (value): value is string => typeof value === "string" && value.trim().length > 0,
  );
  let bodyDetails: Record<string, unknown> | undefined;
  let bodyLimit: unknown;
  let bodyEstimated: unknown;
  let bodyMaxRequestBytes: unknown;
  for (const parsedBody of parsedBodies) {
    const errorObject = isRecord(parsedBody.error) ? parsedBody.error : undefined;
    const nestedDetails = isRecord(parsedBody.details)
      ? parsedBody.details
      : errorObject && isRecord(errorObject.details)
        ? errorObject.details
        : undefined;
    for (const candidate of [
      parsedBody.code,
      parsedBody.errorCode,
      errorObject?.code,
      nestedDetails?.code,
    ]) {
      if (typeof candidate === "string" && candidate.trim()) codes.push(candidate);
    }
    bodyLimit ??= parsedBody.limit ?? errorObject?.limit ?? nestedDetails?.limit;
    bodyEstimated ??=
      parsedBody.estimated ??
      parsedBody.estimatedInputTokens ??
      errorObject?.estimated ??
      nestedDetails?.estimated;
    bodyMaxRequestBytes ??=
      parsedBody.maxRequestBytes ?? errorObject?.maxRequestBytes ?? nestedDetails?.maxRequestBytes;
    if (!bodyDetails && nestedDetails) bodyDetails = nestedDetails;
  }

  const named = codes.some(isSizeCode);
  const is413 = resolvedStatus === 413;
  if (!named && !is413) return undefined;
  // A coded 413 that explicitly says it is something else (for example an
  // unrelated gateway error) is not a confirmed size rejection. A bare 413 is
  // still treated as a size rejection from a gateway or proxy; a size code
  // without 413 also counts.
  if (!named && is413 && codes.length > 0) return undefined;
  const limit =
    positive(details?.limit) ?? positive(bodyDetails?.limit) ?? positive(bodyLimit);
  const estimated =
    positive(details?.estimated) ?? positive(bodyDetails?.estimated) ?? positive(bodyEstimated);
  const maxRequestBytes =
    positive(details?.maxRequestBytes) ??
    positive(bodyDetails?.maxRequestBytes) ??
    positive(bodyMaxRequestBytes);
  return {
    code: "INPUT_TOO_LARGE",
    ...(resolvedStatus !== undefined ? { status: resolvedStatus } : {}),
    ...(limit !== undefined ? { limit } : {}),
    ...(estimated !== undefined ? { estimated } : {}),
    ...(maxRequestBytes !== undefined ? { maxRequestBytes } : {}),
  };
}
