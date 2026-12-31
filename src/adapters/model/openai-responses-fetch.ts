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

export interface OpenAIResponsesFetchOptions {
  apiKey?: string;
  apiKeyOptional?: boolean;
  baseUrl?: string;
  responsesPath?: string;
  headers?: Record<string, string>;
  fetchImpl?: typeof fetch;
}

type ResponsesContentPart =
  | { type: "input_text"; text: string }
  | { type: "input_image"; image_url: string };

type ResponsesInputItem =
  | { type: "message"; role: "user" | "assistant"; content: string | ResponsesContentPart[] }
  | { type: "function_call"; call_id: string; name: string; arguments: string }
  | { type: "function_call_output"; call_id: string; output: string };

interface ResponsesApiOutputItem {
  type?: string;
  id?: string;
  call_id?: string;
  name?: string;
  arguments?: string;
  content?: Array<{ type?: string; text?: string }>;
}

interface ResponsesApiUsage {
  input_tokens?: number;
  output_tokens?: number;
  total_tokens?: number;
  input_tokens_details?: { cached_tokens?: number };
  output_tokens_details?: { reasoning_tokens?: number };
}

interface ResponsesApiResponse {
  id?: string;
  model?: string;
  status?: string;
  incomplete_details?: { reason?: string } | null;
  error?: { message?: string; code?: string };
  output?: ResponsesApiOutputItem[];
  output_text?: string;
  usage?: ResponsesApiUsage;
}

interface ResponsesSseEvent {
  type?: string;
  delta?: string;
  output_index?: number;
  call_id?: string;
  item?: ResponsesApiOutputItem;
  response?: ResponsesApiResponse;
  error?: { message?: string; code?: string };
}

function toResponsesInput(messages: readonly Message[]): ResponsesInputItem[] {
  const items: ResponsesInputItem[] = [];
  for (const msg of messages) {
    if (msg.role === "tool") {
      items.push({
        type: "function_call_output",
        call_id: msg.callId,
        output: typeof msg.content === "string" ? msg.content : JSON.stringify(msg.content),
      });
    } else if (msg.role === "assistant") {
      if (msg.content) {
        items.push({ type: "message", role: "assistant", content: msg.content });
      }
      for (const tc of msg.toolCalls ?? []) {
        items.push({
          type: "function_call",
          call_id: tc.callId,
          name: tc.name,
          arguments: JSON.stringify(tc.arguments),
        });
      }
    } else if (msg.role === "system") {
      items.push({ type: "message", role: "user", content: `System context:\n${msg.content}` });
    } else if (msg.role === "summary") {
      items.push({ type: "message", role: "user", content: `Conversation summary:\n${msg.content}` });
    } else {
      const parts = msg.parts ?? [];
      const hasMedia = parts.some((part) => part.type === "image" || part.type === "file");
      if (hasMedia) {
        const content: ResponsesContentPart[] = [];
        if (msg.content) content.push({ type: "input_text", text: msg.content });
        for (const part of parts) {
          if (part.type === "text") content.push({ type: "input_text", text: part.text });
          else if (part.type === "image" || part.type === "file") {
            content.push({ type: "input_image", image_url: part.url });
          }
        }
        items.push({ type: "message", role: "user", content });
      } else {
        items.push({ type: "message", role: "user", content: msg.content });
      }
    }
  }
  return items;
}

function parseJsonObject(raw: string | undefined): JsonObject {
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

export class OpenAIResponsesFetchAdapter implements ModelProviderPort {
  readonly id = "openai-responses-fetch";
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly responsesPath: string;
  private readonly headers: Record<string, string>;
  private readonly fetchFn: typeof fetch;

  constructor(options: OpenAIResponsesFetchOptions) {
    if (!options.apiKey && !options.apiKeyOptional) {
      throw new TerminalRunError("OpenAIResponsesFetchAdapter requires a non-empty apiKey");
    }
    this.apiKey = options.apiKey ?? "";
    this.baseUrl = (options.baseUrl ?? "https://api.openai.com/v1").replace(/\/+$/, "");
    this.responsesPath = options.responsesPath ?? "/responses";
    this.headers = options.headers ?? {};
    this.fetchFn = options.fetchImpl ?? fetch;
  }

  async generate(
    request: ModelRequest,
    options?: ModelGenerateOptions,
  ): Promise<ModelResponse> {
    const streaming = typeof options?.onDelta === "function";
    const body: Record<string, unknown> = {
      model: request.model,
      instructions: request.systemInstructions,
      input: toResponsesInput(request.messages),
      stream: streaming,
    };
    if (request.tools.length > 0) {
      body.tools = request.tools.map((tool) => ({
        type: "function",
        name: tool.name,
        description: tool.description,
        parameters: tool.inputSchema,
      }));
    }
    if (request.toolChoice !== undefined) body.tool_choice = request.toolChoice;
    if (request.responseFormat) {
      body.text = {
        format: {
          type: "json_schema",
          name: request.responseFormat.name ?? "output",
          schema: request.responseFormat.schema,
          strict: request.responseFormat.strict ?? true,
        },
      };
    }
    if (request.temperature !== undefined) body.temperature = request.temperature;
    if (request.maxOutputTokens !== undefined) body.max_output_tokens = request.maxOutputTokens;
    if (request.reasoningEffort !== undefined) {
      body.reasoning = { effort: request.reasoningEffort };
    }

    const reqHeaders: Record<string, string> = {
      "content-type": "application/json",
      ...this.headers,
    };
    if (this.apiKey) reqHeaders.authorization = `Bearer ${this.apiKey}`;

    const path = this.responsesPath.startsWith("/") ? this.responsesPath : `/${this.responsesPath}`;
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
        throw new TerminalRunError("Responses API request aborted", undefined, err);
      }
      throw new RetryableOperationError("Responses API network error", undefined, err);
    }

    if (!response.ok) {
      const errText = await response.text().catch(() => "");
      if (response.status === 429 || response.status >= 500) {
        throw new RetryableOperationError(`Responses API HTTP ${response.status}`, {
          status: response.status,
          body: errText.slice(0, 500),
        });
      }
      throw new TerminalRunError(`Responses API HTTP ${response.status}: ${errText.slice(0, 500)}`);
    }

    if (!streaming) {
      const data = (await response.json()) as ResponsesApiResponse;
      if (data.error) {
        throw new TerminalRunError(data.error.message ?? "Responses API returned error", {
          code: data.error.code,
        });
      }
      return this.parseCompletedResponse(data);
    }

    if (!response.body) {
      throw new TerminalRunError("Responses API streaming response had empty body");
    }

    let content = "";
    let finalResp: ResponsesApiResponse | undefined;
    const toolAcc = new Map<number, { callId: string; name: string; args: string }>();

    await consumeSseDataLines(response.body, (payload) => {
      const ev = JSON.parse(payload) as ResponsesSseEvent;
      if (ev.type === "error" || ev.type === "response.failed") {
        const msg = ev.error?.message ?? ev.response?.error?.message ?? "Responses API stream error";
        throw new RetryableOperationError(msg, { code: ev.error?.code ?? ev.response?.error?.code });
      }
      if (ev.type === "response.output_text.delta" && ev.delta) {
        content += ev.delta;
        options.onDelta!({ type: "text.delta", delta: ev.delta });
      } else if (ev.type === "response.output_item.added" && ev.item?.type === "function_call") {
        const idx = ev.output_index ?? toolAcc.size;
        toolAcc.set(idx, {
          callId: ev.item.call_id ?? ev.item.id ?? `call_${idx}`,
          name: ev.item.name ?? "",
          args: ev.item.arguments ?? "",
        });
      } else if (ev.type === "response.function_call_arguments.delta" && ev.delta !== undefined) {
        const idx = ev.output_index ?? 0;
        const entry = toolAcc.get(idx);
        if (entry) entry.args += ev.delta;
      } else if (
        (ev.type === "response.completed" || ev.type === "response.incomplete") &&
        ev.response
      ) {
        finalResp = ev.response;
      }
    });

    if (finalResp) {
      const parsed = this.parseCompletedResponse(finalResp);
      return {
        ...parsed,
        content: parsed.content || content,
      };
    }

    const toolCalls: ToolCallRequest[] = [...toolAcc.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([, entry]) => ({
        callId: entry.callId,
        name: entry.name,
        arguments: parseJsonObject(entry.args),
      }));

    return {
      content,
      toolCalls,
      finishReason: toolCalls.length > 0 ? "tool_calls" : "stop",
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, usageReported: false },
    };
  }

  private parseCompletedResponse(data: ResponsesApiResponse): ModelResponse {
    if (data.status === "incomplete") {
      if (data.incomplete_details?.reason !== "max_output_tokens") {
        throw new TerminalRunError("Responses API returned incomplete output", {
          reason: data.incomplete_details?.reason ?? "unknown",
        });
      }
      if (data.output?.some((item) => item.type === "function_call")) {
        throw new TerminalRunError("Responses API truncated a tool call");
      }
    }
    let content = data.output_text ?? "";
    const toolCalls: ToolCallRequest[] = [];
    for (const item of data.output ?? []) {
      if (item.type === "message" && !data.output_text) {
        for (const part of item.content ?? []) {
          if (part.text) content += part.text;
        }
      } else if (item.type === "function_call") {
        toolCalls.push({
          callId: item.call_id ?? item.id ?? `call_${toolCalls.length}`,
          name: item.name ?? "",
          arguments: parseJsonObject(item.arguments),
        });
      }
    }
    const inputTokens = data.usage?.input_tokens ?? 0;
    const outputTokens = data.usage?.output_tokens ?? 0;
    const reasoningTokens = data.usage?.output_tokens_details?.reasoning_tokens;
    return {
      content,
      toolCalls,
      finishReason: toolCalls.length > 0 ? "tool_calls" : data.status === "incomplete" ? "length" : "stop",
      usage: {
        inputTokens,
        outputTokens,
        totalTokens: data.usage?.total_tokens ?? inputTokens + outputTokens,
        ...usageCost(data.usage),
          cachedInputTokens: data.usage?.input_tokens_details?.cached_tokens,
        ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
        ...(data.usage === undefined ? { usageReported: false } : {}),
      },
      ...(typeof data.model === "string" && data.model ? { servedModel: data.model } : {}),
      ...(typeof data.id === "string" && data.id ? { responseId: data.id } : {}),
    };
  }
}

export function createOpenAIResponsesFetchAdapter(
  options: OpenAIResponsesFetchOptions,
): OpenAIResponsesFetchAdapter {
  return new OpenAIResponsesFetchAdapter(options);
}
