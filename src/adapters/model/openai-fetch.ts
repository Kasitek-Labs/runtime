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

function throwWireError(err: WireErrorObject): never {
  const codeNum = typeof err.code === "number" ? err.code : Number(err.code);
  const msg = err.message ?? "Model provider returned an error payload";
  if (codeNum === 429 || (Number.isFinite(codeNum) && codeNum >= 500) || err.type === "rate_limit_error") {
    throw new RetryableOperationError(msg, { code: err.code, type: err.type });
  }
  throw new TerminalRunError(msg, { code: err.code, type: err.type });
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
      if (response.status === 429 || response.status >= 500) {
        throw new RetryableOperationError(
          `Model provider returned transient HTTP ${response.status}`,
          { status: response.status, body: errText.slice(0, 500) },
        );
      }
      throw new TerminalRunError(
        `Model provider returned HTTP ${response.status}: ${errText.slice(0, 500)}`,
        { status: response.status, body: errText.slice(0, 2_000) },
      );
    }

    if (!streaming) {
      const data = (await response.json()) as WireCompletionResponse;
      if (data.error) throwWireError(data.error);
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
      if (chunk.error) throwWireError(chunk.error);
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
