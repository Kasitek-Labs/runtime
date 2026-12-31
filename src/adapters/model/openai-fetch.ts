import { usageCost } from "./usage-cost.js";
import {
  RetryableOperationError,
  TerminalRunError,
  type JsonObject,
  type Message,
  type ModelCapabilities,
  type ModelGenerateOptions,
  type ModelProviderPort,
  type ModelRequest,
  type ModelResponse,
  type PreparedModelRequest,
  type ToolCallRequest,
} from "../../contracts/index.js";
import { parseDsmlToolCalls } from "../../contracts/dsml.js";
import { consumeSseDataLines } from "./sse.js";

export interface OpenAICompatibleFetchOptions {
  apiKey?: string;
  apiKeyOptional?: boolean;
  baseUrl?: string;
  chatCompletionsPath?: string;
  queryParams?: Record<string, string>;
  authHeader?: string;
  authScheme?: string;
  includeUsageInStream?: boolean;
  maxTokensField?: "max_tokens" | "max_completion_tokens";
  headers?: Record<string, string>;
  fetchImpl?: typeof fetch;
}

type WireContentPart =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string } };

interface WireMessage {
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

interface WireToolCallDelta {
  index: number;
  id?: string;
  function?: { name?: string; arguments?: string };
}

interface WireErrorObject {
  message?: string;
  code?: string | number;
  type?: string;
}

const MAX_ERROR_CODE_LENGTH = 128;
const MAX_ERROR_MESSAGE_LENGTH = 500;
const MAX_ERROR_BODY_LENGTH = 2_000;

const SECRET_PATTERNS: readonly RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{16,}\b/g,
  /\bghp_[A-Za-z0-9]{20,}\b/g,
  /\bBearer\s+[A-Za-z0-9._-]{16,}\b/gi,
];

const QUOTA_EXHAUSTION_CODES = new Set([
  "insufficient_quota",
  "quota_exceeded",
  "daily_token_quota_exceeded",
  "daily_request_quota_exceeded",
  "billing_hard_limit_reached",
  "insufficient_credits",
  "insufficient_credit",
  "credits_exhausted",
]);

interface ProviderErrorInfo {
  code?: string;
  type?: string;
  message?: string;
  body: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function boundErrorText(value: string, maxLength: number, secrets: readonly string[] = []): string {
  let out = value;
  for (const secret of secrets) {
    if (secret.length >= 4 && out.includes(secret)) {
      out = out.split(secret).join("[REDACTED]");
    }
  }
  for (const pattern of SECRET_PATTERNS) {
    pattern.lastIndex = 0;
    out = out.replace(pattern, "[REDACTED]");
  }
  const trimmed = out.trim();
  return trimmed.length > maxLength ? trimmed.slice(0, maxLength) : trimmed;
}

function readErrorString(
  value: unknown,
  maxLength: number,
  secrets: readonly string[],
): string | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  if (typeof value !== "string") return undefined;
  const bounded = boundErrorText(value, maxLength, secrets);
  return bounded.length > 0 ? bounded : undefined;
}

function parseProviderErrorBody(bodyText: string, apiKey: string): ProviderErrorInfo {
  const secrets = apiKey ? [apiKey] : [];
  const body = boundErrorText(bodyText, MAX_ERROR_BODY_LENGTH, secrets);
  if (!body) return { body: "" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    return { body };
  }
  if (!isRecord(parsed)) return { body };
  const errorObject = isRecord(parsed.error) ? parsed.error : undefined;
  const code = readErrorString(
    errorObject?.code ?? parsed.code,
    MAX_ERROR_CODE_LENGTH,
    secrets,
  );
  const type = readErrorString(
    errorObject?.type ?? parsed.type,
    MAX_ERROR_CODE_LENGTH,
    secrets,
  );
  const message =
    readErrorString(
      errorObject?.message ?? parsed.message,
      MAX_ERROR_MESSAGE_LENGTH,
      secrets,
    ) ??
    (typeof parsed.error === "string"
      ? readErrorString(parsed.error, MAX_ERROR_MESSAGE_LENGTH, secrets)
      : undefined);
  return {
    body,
    ...(code !== undefined ? { code } : {}),
    ...(type !== undefined ? { type } : {}),
    ...(message !== undefined ? { message } : {}),
  };
}

function isQuotaExhaustedError(info: Pick<ProviderErrorInfo, "code" | "type">): boolean {
  for (const raw of [info.code, info.type]) {
    if (!raw) continue;
    const normalized = raw.trim().toLowerCase().replace(/[\s-]+/g, "_");
    if (QUOTA_EXHAUSTION_CODES.has(normalized)) return true;
    if (
      /(?:quota|credit|billing|plan|subscription|payment)/.test(normalized) &&
      /(?:exceed|exhaust|insufficient|required|depleted|hard_limit|limit_reached|limit_exceeded|out_of|used_up)/.test(
        normalized,
      )
    ) {
      return true;
    }
  }
  return false;
}

function providerErrorDetails(status: number, info: ProviderErrorInfo): Record<string, unknown> {
  return {
    status,
    ...(info.code !== undefined ? { code: info.code } : {}),
    ...(info.type !== undefined ? { type: info.type } : {}),
    ...(info.message !== undefined ? { message: info.message } : {}),
    body: info.body,
  };
}

function providerErrorSuffix(info: Pick<ProviderErrorInfo, "code" | "message">): string {
  if (info.code && info.message) return ` ${info.code}: ${info.message}`;
  if (info.code) return ` ${info.code}`;
  if (info.message) return `: ${info.message}`;
  return "";
}

function terminalProviderError(status: number, info: ProviderErrorInfo): TerminalRunError {
  const suffix = providerErrorSuffix(info);
  const message =
    suffix.length > 0
      ? `Model provider returned HTTP ${status}${suffix}`
      : info.body
        ? `Model provider returned HTTP ${status}: ${info.body}`
        : `Model provider returned HTTP ${status}`;
  return new TerminalRunError(message, providerErrorDetails(status, info));
}

function retryableProviderError(status: number, info: ProviderErrorInfo): RetryableOperationError {
  const suffix = providerErrorSuffix(info);
  const message =
    suffix.length > 0
      ? `Model provider returned transient HTTP ${status}${suffix}`
      : `Model provider returned transient HTTP ${status}`;
  return new RetryableOperationError(message, providerErrorDetails(status, info));
}

interface WireCompletionResponse {
  error?: WireErrorObject;
  id?: string;
  model?: string;
  choices?: Array<{
    message?: {
      content?: string | null;
      tool_calls?: Array<{
        id?: string;
        function?: { name?: string; arguments?: string };
      }>;
    };
    finish_reason?: string | null;
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
    prompt_tokens_details?: { cached_tokens?: number };
    completion_tokens_details?: { reasoning_tokens?: number };
  };
}

interface WireStreamChunk {
  error?: WireErrorObject;
  id?: string;
  model?: string;
  choices?: Array<{
    delta?: {
      content?: string | null;
      tool_calls?: WireToolCallDelta[];
    };
    finish_reason?: string | null;
  }>;
  usage?: WireCompletionResponse["usage"];
}

function throwWireError(err: WireErrorObject, apiKey = ""): never {
  const secrets = apiKey ? [apiKey] : [];
  const code = readErrorString(err.code, MAX_ERROR_CODE_LENGTH, secrets);
  const type = readErrorString(err.type, MAX_ERROR_CODE_LENGTH, secrets);
  const rawMessage = readErrorString(err.message, MAX_ERROR_MESSAGE_LENGTH, secrets);
  const message = rawMessage ?? "Model provider returned an error payload";
  const codeNum = typeof err.code === "number" ? err.code : Number(err.code);
  const details = {
    ...(code !== undefined ? { code } : {}),
    ...(type !== undefined ? { type } : {}),
    ...(rawMessage !== undefined ? { message: rawMessage } : {}),
  };
  if (
    !isQuotaExhaustedError({ code, type }) &&
    (codeNum === 429 ||
      (Number.isFinite(codeNum) && codeNum >= 500) ||
      type?.toLowerCase() === "rate_limit_error" ||
      code?.toUpperCase() === "RATE_LIMITED")
  ) {
    throw new RetryableOperationError(message, details);
  }
  throw new TerminalRunError(message, details);
}

function toWireMessages(systemInstructions: string, messages: readonly Message[]): WireMessage[] {
  const out: WireMessage[] = [{ role: "system", content: systemInstructions }];
  for (const msg of messages) {
    if (msg.role === "tool") {
      out.push({
        role: "tool",
        tool_call_id: msg.callId,
        name: msg.toolName,
        content: typeof msg.content === "string" ? msg.content : JSON.stringify(msg.content),
      });
    } else if (msg.role === "assistant") {
      out.push({
        role: "assistant",
        content: msg.content || null,
        tool_calls: msg.toolCalls?.map((tc) => ({
          id: tc.callId,
          type: "function",
          function: { name: tc.name, arguments: JSON.stringify(tc.arguments) },
        })),
      });
    } else if (msg.role === "system") {
      out.push({ role: "system", content: msg.content });
    } else if (msg.role === "summary") {
      out.push({ role: "system", content: `Conversation summary:\n${msg.content}` });
    } else {
      const parts = msg.parts ?? [];
      const hasMedia = parts.some((part) => part.type === "image" || part.type === "file");
      if (hasMedia) {
        const content: WireContentPart[] = [];
        if (msg.content) content.push({ type: "text", text: msg.content });
        for (const part of parts) {
          if (part.type === "text") content.push({ type: "text", text: part.text });
          else if (part.type === "image" || part.type === "file") {
            content.push({ type: "image_url", image_url: { url: part.url } });
          }
        }
        out.push({ role: "user", content });
      } else {
        out.push({ role: "user", content: msg.content });
      }
    }
  }
  return out;
}

function parseToolArguments(raw: string | undefined): JsonObject {
  if (!raw || !raw.trim()) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      return parsed as JsonObject;
    }
    return { _raw: raw };
  } catch {
    return { _malformedJson: raw };
  }
}

function normalizeFinishReason(reason: string | null | undefined, hasToolCalls: boolean): ModelResponse["finishReason"] {
  if (reason === "length" && hasToolCalls) throw new TerminalRunError("Model truncated a tool call");
  if (reason === "tool_calls" || hasToolCalls) return "tool_calls";
  if (reason === "length") return "length";
  if (reason === "content_filter") return "error";
  return "stop";
}

export class OpenAICompatibleFetchAdapter implements ModelProviderPort {
  readonly id = "openai-compatible-fetch";
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly chatCompletionsPath: string;
  private readonly queryParams?: Record<string, string>;
  private readonly authHeader: string;
  private readonly authScheme: string;
  private readonly includeUsageInStream: boolean;
  private readonly maxTokensField: "max_tokens" | "max_completion_tokens";
  private readonly headers: Record<string, string>;
  private readonly fetchFn: typeof fetch;
  /** Optional route limits advertised by the managed gateway for this adapter. */
  readonly capabilities?: ModelCapabilities;

  constructor(options: OpenAICompatibleFetchOptions) {
    if (!options.apiKey && !options.apiKeyOptional) {
      throw new TerminalRunError("OpenAICompatibleFetchAdapter requires a non-empty apiKey");
    }
    this.apiKey = options.apiKey ?? "";
    this.baseUrl = (options.baseUrl ?? "https://api.openai.com/v1").replace(/\/+$/, "");
    this.chatCompletionsPath = options.chatCompletionsPath ?? "/chat/completions";
    this.queryParams = options.queryParams;
    this.authHeader = options.authHeader ?? "authorization";
    this.authScheme = options.authScheme ?? "Bearer";
    this.includeUsageInStream = options.includeUsageInStream ?? true;
    this.maxTokensField = options.maxTokensField ?? "max_tokens";
    this.headers = options.headers ?? {};
    this.fetchFn = options.fetchImpl ?? fetch;
  }

  private buildUrl(): string {
    const path = this.chatCompletionsPath.startsWith("/")
      ? this.chatCompletionsPath
      : `/${this.chatCompletionsPath}`;
    const base = `${this.baseUrl}${path}`;
    if (!this.queryParams || Object.keys(this.queryParams).length === 0) {
      return base;
    }
    const qs = new URLSearchParams(this.queryParams).toString();
    return `${base}${base.includes("?") ? "&" : "?"}${qs}`;
  }

  /**
   * Side-effect-free construction of the exact outbound body. `generate` sends
   * this same serialization, so a runtime measurement of the prepared payload
   * matches what the gateway receives.
   */
  prepareRequest(
    request: ModelRequest,
    options?: ModelGenerateOptions,
  ): PreparedModelRequest {
    const streaming = typeof options?.onDelta === "function";
    return { body: JSON.stringify(this.buildBody(request, streaming)) };
  }

  private buildBody(request: ModelRequest, streaming: boolean): Record<string, unknown> {
    const body: Record<string, unknown> = {
      model: request.model,
      messages: toWireMessages(request.systemInstructions, request.messages),
      stream: streaming,
    };
    if (streaming && this.includeUsageInStream) {
      body.stream_options = { include_usage: true };
    }
    if (request.tools.length > 0) {
      body.tools = request.tools.map((tool) => ({
        type: "function",
        function: {
          name: tool.name,
          description: tool.description,
          parameters: tool.inputSchema,
        },
      }));
    }
    if (request.temperature !== undefined) body.temperature = request.temperature;
    if (request.toolChoice !== undefined) body.tool_choice = request.toolChoice;
    if (request.responseFormat) {
      body.response_format = {
        type: "json_schema",
        json_schema: {
          name: request.responseFormat.name ?? "output",
          schema: request.responseFormat.schema,
          strict: request.responseFormat.strict ?? true,
        },
      };
    }
    if (request.maxOutputTokens !== undefined) {
      body[this.maxTokensField] = request.maxOutputTokens;
    }
    if (request.reasoningEffort !== undefined) {
      body.reasoning_effort = request.reasoningEffort;
    }
    return body;
  }

  async generate(
    request: ModelRequest,
    options?: ModelGenerateOptions,
  ): Promise<ModelResponse> {
    const streaming = typeof options?.onDelta === "function";
    const prepared = this.prepareRequest(request, options);

    const reqHeaders: Record<string, string> = {
      "content-type": "application/json",
      ...this.headers,
    };
    if (this.apiKey) {
      reqHeaders[this.authHeader] = this.authScheme ? `${this.authScheme} ${this.apiKey}` : this.apiKey;
    }

    let response: Response;
    try {
      response = await this.fetchFn(this.buildUrl(), {
        method: "POST",
        headers: reqHeaders,
        body: prepared.body,
        signal: options?.signal,
      });
    } catch (err) {
      if (options?.signal?.aborted) {
        throw new TerminalRunError("Model HTTP request aborted", undefined, err);
      }
      throw new RetryableOperationError("Model HTTP request failed due to network error", undefined, err);
    }

    if (!response.ok) {
      const errText = await response.text().catch(() => "");
      const info = parseProviderErrorBody(errText, this.apiKey);
      if (response.status === 429) {
        if (isQuotaExhaustedError(info)) {
          throw terminalProviderError(response.status, info);
        }
        throw retryableProviderError(response.status, info);
      }
      if (response.status >= 500) {
        throw new RetryableOperationError(
          `Model provider returned transient HTTP ${response.status}`,
          providerErrorDetails(response.status, info),
        );
      }
      throw terminalProviderError(response.status, info);
    }

    if (!streaming) {
      const data = (await response.json()) as WireCompletionResponse;
      if (data.error) throwWireError(data.error, this.apiKey);
      const choice = data.choices?.[0];
      const msg = choice?.message;
      const parsedContent = parseDsmlToolCalls(msg?.content ?? "");
      const toolCalls: ToolCallRequest[] = [
        ...(msg?.tool_calls ?? []).map((tc, idx) => ({
          callId: tc.id || `call_${idx}`,
          name: tc.function?.name ?? "",
          arguments: parseToolArguments(tc.function?.arguments),
        })),
        ...parsedContent.toolCalls,
      ];
      const inputTokens = data.usage?.prompt_tokens ?? 0;
      const outputTokens = data.usage?.completion_tokens ?? 0;
      const reasoningTokens = data.usage?.completion_tokens_details?.reasoning_tokens;
      return {
        content: parsedContent.content,
        toolCalls,
        finishReason: normalizeFinishReason(choice?.finish_reason, toolCalls.length > 0),
        usage: {
          inputTokens,
          outputTokens,
          totalTokens: data.usage?.total_tokens ?? inputTokens + outputTokens,
          ...usageCost(data.usage),
          cachedInputTokens: data.usage?.prompt_tokens_details?.cached_tokens,
          ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
          ...(data.usage === undefined ? { usageReported: false } : {}),
        },
        ...(typeof data.model === "string" && data.model ? { servedModel: data.model } : {}),
        ...(typeof data.id === "string" && data.id ? { responseId: data.id } : {}),
      };
    }

    if (!response.body) {
      throw new TerminalRunError("Model streaming response had empty body");
    }

    return this.consumeSseStream(response.body, options);
  }
  private async consumeSseStream(
    body: ReadableStream<Uint8Array>,
    options: ModelGenerateOptions,
  ): Promise<ModelResponse> {
    let content = "";
    let finishReasonRaw: string | null | undefined;
    let usage: WireCompletionResponse["usage"] | undefined;
    let servedModel: string | undefined;
    let responseId: string | undefined;
    const toolAcc = new Map<number, { id: string; name: string; args: string }>();

    await consumeSseDataLines(body, (payload) => {
      const chunk = JSON.parse(payload) as WireStreamChunk;
      if (chunk.error) throwWireError(chunk.error, this.apiKey);
      if (typeof chunk.model === "string" && chunk.model) servedModel = chunk.model;
      if (typeof chunk.id === "string" && chunk.id) responseId = chunk.id;
      if (chunk.usage) usage = chunk.usage;
      const choice = chunk.choices?.[0];
      if (!choice) return;
      if (choice.finish_reason !== undefined && choice.finish_reason !== null) {
        finishReasonRaw = choice.finish_reason;
      }
      const delta = choice.delta;
      if (delta?.content) {
        content += delta.content;
        options.onDelta?.({ type: "text.delta", delta: delta.content });
      }
      if (delta?.tool_calls) {
        for (const tc of delta.tool_calls) {
          const entry = toolAcc.get(tc.index) ?? {
            id: tc.id || `call_${tc.index}`,
            name: "",
            args: "",
          };
          if (tc.id) entry.id = tc.id;
          if (tc.function?.name) entry.name += tc.function.name;
          if (tc.function?.arguments) entry.args += tc.function.arguments;
          toolAcc.set(tc.index, entry);
          options.onToolCallDelta?.({
            index: tc.index,
            ...(tc.id !== undefined ? { callId: tc.id } : {}),
            ...(tc.function?.name !== undefined ? { name: tc.function.name } : {}),
            ...(tc.function?.arguments !== undefined
              ? { argumentsDelta: tc.function.arguments }
              : {}),
          });
        }
      }
    });

    const parsedContent = parseDsmlToolCalls(content);
    const toolCalls: ToolCallRequest[] = [
      ...[...toolAcc.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([, entry]) => ({
          callId: entry.id,
          name: entry.name,
          arguments: parseToolArguments(entry.args),
        })),
      ...parsedContent.toolCalls,
    ];
    const inputTokens = usage?.prompt_tokens ?? 0;
    const outputTokens = usage?.completion_tokens ?? 0;
    const reasoningTokens = usage?.completion_tokens_details?.reasoning_tokens;

    return {
      content: parsedContent.content,
      toolCalls,
      finishReason: normalizeFinishReason(finishReasonRaw, toolCalls.length > 0),
      usage: {
        inputTokens,
        outputTokens,
        totalTokens: usage?.total_tokens ?? inputTokens + outputTokens,
        ...usageCost(usage),
        cachedInputTokens: usage?.prompt_tokens_details?.cached_tokens,
        ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
        ...(usage === undefined ? { usageReported: false } : {}),
      },
      ...(servedModel ? { servedModel } : {}),
      ...(responseId ? { responseId } : {}),
    };
  }
}

export function createOpenAICompatibleFetchAdapter(
  options: OpenAICompatibleFetchOptions,
): OpenAICompatibleFetchAdapter {
  return new OpenAICompatibleFetchAdapter(options);
}
