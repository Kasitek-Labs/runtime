import { usageCost } from "./usage-cost.js";
import {
  RetryableOperationError,
  TerminalRunError,
  type JsonObject,
  type Message,
  type ModelGenerateOptions,
  type ModelProviderPort,
  type ModelRequest,
  type ModelResponse,
  type ToolCallRequest,
} from "../../contracts/index.js";
import { consumeSseDataLines } from "./sse.js";

export interface AnthropicFetchOptions {
  apiKey?: string;
  apiKeyOptional?: boolean;
  baseUrl?: string;
  messagesPath?: string;
  authHeader?: string;
  authScheme?: string;
  anthropicVersion?: string;
  headers?: Record<string, string>;
  fetchImpl?: typeof fetch;
}

// Messages requires max_tokens even for direct adapter use without a preset.
export const ANTHROPIC_PRESET_OUTPUT_TOKENS = 8_192;

type AnthropicContentBlock =
  | { type: "text"; text: string }
  | { type: "image"; source: { type: "url"; url: string } }
  | { type: "tool_use"; id: string; name: string; input: JsonObject }
  | { type: "tool_result"; tool_use_id: string; content: string; is_error?: boolean };

interface AnthropicWireMessage {
  role: "user" | "assistant";
  content: string | AnthropicContentBlock[];
}

interface AnthropicResponseBody {
  id?: string;
  model?: string;
  content?: Array<
    | { type: "text"; text?: string }
    | { type: "tool_use"; id?: string; name?: string; input?: JsonObject }
  >;
  stop_reason?: string | null;
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
    cache_read_input_tokens?: number;
  };
}

interface AnthropicSseEvent {
  type?: string;
  index?: number;
  error?: { type?: string; message?: string };
  content_block?: { type?: string; id?: string; name?: string; text?: string };
  delta?: {
    type?: string;
    text?: string;
    partial_json?: string;
    stop_reason?: string | null;
  };
  message?: {
    id?: string;
    model?: string;
    usage?: AnthropicResponseBody["usage"];
  };
  usage?: AnthropicResponseBody["usage"];
}

function toAnthropicMessages(messages: readonly Message[]): AnthropicWireMessage[] {
  const out: AnthropicWireMessage[] = [];
  for (const msg of messages) {
    if (msg.role === "tool") {
      const resultBlock: AnthropicContentBlock = {
        type: "tool_result",
        tool_use_id: msg.callId,
        content: typeof msg.content === "string" ? msg.content : JSON.stringify(msg.content),
        ...(msg.isError ? { is_error: true } : {}),
      };
      const prev = out[out.length - 1];
      if (prev && prev.role === "user" && Array.isArray(prev.content)) {
        prev.content.push(resultBlock);
      } else {
        out.push({ role: "user", content: [resultBlock] });
      }
    } else if (msg.role === "assistant") {
      const blocks: AnthropicContentBlock[] = [];
      if (msg.content) {
        blocks.push({ type: "text", text: msg.content });
      }
      for (const tc of msg.toolCalls ?? []) {
        blocks.push({
          type: "tool_use",
          id: tc.callId,
          name: tc.name,
          input: tc.arguments,
        });
      }
      out.push({ role: "assistant", content: blocks.length > 0 ? blocks : "" });
    } else if (msg.role === "system") {
      out.push({ role: "user", content: `System context:\n${msg.content}` });
    } else if (msg.role === "summary") {
      out.push({ role: "user", content: `Conversation summary:\n${msg.content}` });
    } else {
      const parts = msg.parts ?? [];
      const hasMedia = parts.some((part) => part.type === "image" || part.type === "file");
      if (hasMedia) {
        const blocks: AnthropicContentBlock[] = [];
        if (msg.content) blocks.push({ type: "text", text: msg.content });
        for (const part of parts) {
          if (part.type === "text") blocks.push({ type: "text", text: part.text });
          else if (part.type === "image" || part.type === "file") {
            blocks.push({ type: "image", source: { type: "url", url: part.url } });
          }
        }
        out.push({ role: "user", content: blocks });
      } else {
        out.push({ role: "user", content: msg.content });
      }
    }
  }
  return out;
}

function parseJsonInput(raw: string): JsonObject {
  if (!raw.trim()) return {};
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

function normalizeStopReason(
  reason: string | null | undefined,
  hasTools: boolean,
): ModelResponse["finishReason"] {
  if (reason === "tool_use" || hasTools) return "tool_calls";
  if (reason === "max_tokens") return "length";
  return "stop";
}

export class AnthropicFetchAdapter implements ModelProviderPort {
  readonly id = "anthropic-fetch";
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly messagesPath: string;
  private readonly authHeader: string;
  private readonly authScheme: string;
  private readonly anthropicVersion: string;
  private readonly headers: Record<string, string>;
  private readonly fetchFn: typeof fetch;

  constructor(options: AnthropicFetchOptions) {
    if (!options.apiKey && !options.apiKeyOptional) {
      throw new TerminalRunError("AnthropicFetchAdapter requires a non-empty apiKey");
    }
    this.apiKey = options.apiKey ?? "";
    this.baseUrl = (options.baseUrl ?? "https://api.anthropic.com").replace(/\/+$/, "");
    this.messagesPath = options.messagesPath ?? "/v1/messages";
    this.authHeader = options.authHeader ?? "x-api-key";
    this.authScheme = options.authScheme ?? "";
    this.anthropicVersion = options.anthropicVersion ?? "2023-06-01";
    this.headers = options.headers ?? {};
    this.fetchFn = options.fetchImpl ?? fetch;
  }

  async generate(
    request: ModelRequest,
    options?: ModelGenerateOptions,
  ): Promise<ModelResponse> {
    const streaming = typeof options?.onDelta === "function";
    const systemText =
      request.responseFormat
        ? `${request.systemInstructions}\n\nRespond with JSON that matches this schema:\n${JSON.stringify(request.responseFormat.schema)}`
        : request.systemInstructions;
    const maxTokens = request.maxOutputTokens ?? (this as ModelProviderPort).capabilities?.maxOutputTokens ?? ANTHROPIC_PRESET_OUTPUT_TOKENS;
    const body: Record<string, unknown> = {
      model: request.model,
      system:
        request.cache === false || systemText.length === 0
          ? systemText
          : [{ type: "text", text: systemText, cache_control: { type: "ephemeral" } }],
      messages: toAnthropicMessages(request.messages),
      max_tokens: maxTokens,
      stream: streaming,
    };
    if (request.temperature !== undefined) body.temperature = request.temperature;
    if (request.reasoningEffort !== undefined) {
      body.output_config = { effort: request.reasoningEffort };
    }
    if (request.toolChoice !== undefined) {
      body.tool_choice =
        request.toolChoice === "none"
          ? { type: "none" }
          : request.toolChoice === "required"
            ? { type: "any" }
            : { type: "auto" };
    }
    if (request.tools.length > 0) {
      body.tools = request.tools.map((tool, index) => ({
        name: tool.name,
        description: tool.description,
        input_schema: tool.inputSchema,
        ...(request.cache !== false && index === request.tools.length - 1
          ? { cache_control: { type: "ephemeral" } }
          : {}),
      }));
    }

    const reqHeaders: Record<string, string> = {
      "content-type": "application/json",
      "anthropic-version": this.anthropicVersion,
      ...this.headers,
    };
    if (this.apiKey) {
      reqHeaders[this.authHeader] = this.authScheme ? `${this.authScheme} ${this.apiKey}` : this.apiKey;
    }
    const path = this.messagesPath.startsWith("/") ? this.messagesPath : `/${this.messagesPath}`;

    let response: Response;
    try {
      response = await this.fetchFn(`${this.baseUrl}${path}`, {
        method: "POST",
        headers: reqHeaders,
        body: JSON.stringify(body),
        signal: options?.signal,
      });
    } catch (err) {
      if (options?.signal?.aborted) {
        throw new TerminalRunError("Anthropic HTTP request aborted", undefined, err);
      }
      throw new RetryableOperationError("Anthropic HTTP request failed due to network error", undefined, err);
    }

    if (!response.ok) {
      const errText = await response.text().catch(() => "");
      if (response.status === 429 || response.status >= 500) {
        throw new RetryableOperationError(`Anthropic returned transient HTTP ${response.status}`, {
          status: response.status,
          body: errText.slice(0, 500),
        });
      }
      throw new TerminalRunError(
        `Anthropic returned HTTP ${response.status}: ${errText.slice(0, 500)}`,
        { status: response.status },
      );
    }

    if (!streaming) {
      const data = (await response.json()) as AnthropicResponseBody;
      let content = "";
      const toolCalls: ToolCallRequest[] = [];
      for (const block of data.content ?? []) {
        if (block.type === "text" && block.text) {
          content += block.text;
        } else if (block.type === "tool_use") {
          toolCalls.push({
            callId: block.id ?? `call_${toolCalls.length}`,
            name: block.name ?? "",
            arguments: block.input ?? {},
          });
        }
      }
      const inputTokens = data.usage?.input_tokens ?? 0;
      const outputTokens = data.usage?.output_tokens ?? 0;
      return {
        content,
        toolCalls,
        finishReason: normalizeStopReason(data.stop_reason, toolCalls.length > 0),
        usage: {
          inputTokens,
          outputTokens,
          totalTokens: inputTokens + outputTokens,
          ...usageCost(data.usage),
          cachedInputTokens: data.usage?.cache_read_input_tokens,
          ...(data.usage === undefined ? { usageReported: false } : {}),
        },
        ...(typeof data.model === "string" && data.model ? { servedModel: data.model } : {}),
        ...(typeof data.id === "string" && data.id ? { responseId: data.id } : {}),
      };
    }

    if (!response.body) {
      throw new TerminalRunError("Anthropic streaming response had empty body");
    }

    let content = "";
    let stopReason: string | null | undefined;
    let inputTokens = 0;
    let outputTokens = 0;
    let cachedInputTokens: number | undefined;
    let servedModel: string | undefined;
    let responseId: string | undefined;
    let sawUsage = false;
    let reportedCost: { costUsd?: number } = {};
    const toolAcc = new Map<number, { id: string; name: string; argsJson: string }>();

    await consumeSseDataLines(bodyOrCheck(response.body), (payload) => {
      const ev = JSON.parse(payload) as AnthropicSseEvent;
      if (ev.type === "error") {
        const msg = ev.error?.message ?? "Anthropic stream error";
        if (ev.error?.type === "overloaded_error" || ev.error?.type === "rate_limit_error") {
          throw new RetryableOperationError(msg, { type: ev.error?.type });
        }
        throw new TerminalRunError(msg, { type: ev.error?.type });
      }
      if (ev.type === "message_start" && ev.message?.usage) {
        sawUsage = true;
        reportedCost = { ...reportedCost, ...usageCost(ev.message.usage) };
        inputTokens = ev.message.usage.input_tokens ?? inputTokens;
        outputTokens = ev.message.usage.output_tokens ?? outputTokens;
        cachedInputTokens = ev.message.usage.cache_read_input_tokens ?? cachedInputTokens;
        if (typeof ev.message.model === "string" && ev.message.model) servedModel = ev.message.model;
        if (typeof ev.message.id === "string" && ev.message.id) responseId = ev.message.id;
      } else if (ev.type === "content_block_start" && ev.index !== undefined) {
        if (ev.content_block?.type === "tool_use") {
          toolAcc.set(ev.index, {
            id: ev.content_block.id ?? `call_${ev.index}`,
            name: ev.content_block.name ?? "",
            argsJson: "",
          });
          options.onToolCallDelta?.({
            index: ev.index,
            ...(ev.content_block.id !== undefined ? { callId: ev.content_block.id } : {}),
            ...(ev.content_block.name !== undefined ? { name: ev.content_block.name } : {}),
          });
        }
      } else if (ev.type === "content_block_delta" && ev.delta) {
        if (ev.delta.type === "text_delta" && ev.delta.text) {
          content += ev.delta.text;
          options.onDelta!({ type: "text.delta", delta: ev.delta.text });
        } else if (ev.delta.type === "input_json_delta" && ev.delta.partial_json && ev.index !== undefined) {
          const entry = toolAcc.get(ev.index);
          if (entry) entry.argsJson += ev.delta.partial_json;
          options.onToolCallDelta?.({
            index: ev.index,
            argumentsDelta: ev.delta.partial_json,
          });
        }
      } else if (ev.type === "message_delta") {
        reportedCost = { ...reportedCost, ...usageCost(ev.usage) };
        if (ev.delta?.stop_reason !== undefined) stopReason = ev.delta.stop_reason;
        if (ev.usage?.output_tokens !== undefined) {
          sawUsage = true;
          outputTokens = ev.usage.output_tokens;
        }
      }
    });

    const toolCalls: ToolCallRequest[] = [...toolAcc.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([, entry]) => ({
        callId: entry.id,
        name: entry.name,
        arguments: parseJsonInput(entry.argsJson),
      }));

    return {
      content,
      toolCalls,
      finishReason: normalizeStopReason(stopReason, toolCalls.length > 0),
      usage: {
        inputTokens,
        outputTokens,
        totalTokens: inputTokens + outputTokens,
        cachedInputTokens,
        ...reportedCost,
        ...(sawUsage ? {} : { usageReported: false }),
      },
      ...(servedModel ? { servedModel } : {}),
      ...(responseId ? { responseId } : {}),
    };
  }
}

function bodyOrCheck(body: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> {
  return body;
}

export function createAnthropicFetchAdapter(options: AnthropicFetchOptions): AnthropicFetchAdapter {
  return new AnthropicFetchAdapter(options);
}
