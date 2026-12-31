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

export interface GoogleGeminiFetchOptions {
  apiKey?: string;
  apiKeyOptional?: boolean;
  baseUrl?: string;
  authHeader?: string;
  headers?: Record<string, string>;
  fetchImpl?: typeof fetch;
}

type GeminiPart =
  | { text: string }
  | { fileData: { mimeType?: string; fileUri: string } }
  | { functionCall: { id?: string; name: string; args: JsonObject } }
  | { functionResponse: { id?: string; name: string; response: JsonObject } };

interface GeminiContent {
  role: "user" | "model";
  parts: GeminiPart[];
}

interface GeminiResponseBody {
  error?: { code?: number; message?: string; status?: string };
  modelVersion?: string;
  responseId?: string;
  candidates?: Array<{
    content?: { parts?: GeminiPart[] };
    finishReason?: string;
  }>;
  usageMetadata?: {
    promptTokenCount?: number;
    candidatesTokenCount?: number;
    totalTokenCount?: number;
    cachedContentTokenCount?: number;
    thoughtsTokenCount?: number;
  };
}

function toGeminiContents(messages: readonly Message[]): GeminiContent[] {
  const contents: GeminiContent[] = [];
  for (const msg of messages) {
    if (msg.role === "tool") {
      const responsePayload: JsonObject =
        typeof msg.content === "object" && msg.content !== null && !Array.isArray(msg.content)
          ? msg.content
          : { result: msg.content };
      const part: GeminiPart = {
        functionResponse: {
          id: msg.callId,
          name: msg.toolName,
          response: responsePayload,
        },
      };
      const prev = contents[contents.length - 1];
      if (prev && prev.role === "user" && prev.parts.some((p) => "functionResponse" in p)) {
        prev.parts.push(part);
      } else {
        contents.push({ role: "user", parts: [part] });
      }
    } else if (msg.role === "assistant") {
      const parts: GeminiPart[] = [];
      if (msg.content) parts.push({ text: msg.content });
      for (const tc of msg.toolCalls ?? []) {
        parts.push({
          functionCall: {
            id: tc.callId,
            name: tc.name,
            args: tc.arguments,
          },
        });
      }
      contents.push({ role: "model", parts: parts.length > 0 ? parts : [{ text: "" }] });
    } else if (msg.role === "system") {
      contents.push({ role: "user", parts: [{ text: `System context:\n${msg.content}` }] });
    } else if (msg.role === "summary") {
      contents.push({ role: "user", parts: [{ text: `Conversation summary:\n${msg.content}` }] });
    } else {
      const parts = msg.parts ?? [];
      const hasMedia = parts.some((part) => part.type === "image" || part.type === "file");
      if (hasMedia) {
        const mediaParts: GeminiPart[] = [];
        if (msg.content) mediaParts.push({ text: msg.content });
        for (const part of parts) {
          if (part.type === "text") mediaParts.push({ text: part.text });
          else if (part.type === "image" || part.type === "file") {
            mediaParts.push({
              fileData: {
                ...(part.mimeType !== undefined ? { mimeType: part.mimeType } : {}),
                fileUri: part.url,
              },
            });
          }
        }
        contents.push({ role: "user", parts: mediaParts });
      } else {
        contents.push({ role: "user", parts: [{ text: msg.content }] });
      }
    }
  }
  return contents;
}

function normalizeGeminiFinishReason(
  reason: string | undefined,
  hasToolCalls: boolean,
): ModelResponse["finishReason"] {
  if (hasToolCalls) return "tool_calls";
  if (reason === "MAX_TOKENS") return "length";
  if (reason === "SAFETY" || reason === "RECITATION" || reason === "BLOCKLIST") return "error";
  return "stop";
}

export class GoogleGeminiFetchAdapter implements ModelProviderPort {
  readonly id = "google-gemini-fetch";
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly authHeader: string;
  private readonly headers: Record<string, string>;
  private readonly fetchFn: typeof fetch;

  constructor(options: GoogleGeminiFetchOptions) {
    if (!options.apiKey && !options.apiKeyOptional) {
      throw new TerminalRunError("GoogleGeminiFetchAdapter requires a non-empty apiKey");
    }
    this.apiKey = options.apiKey ?? "";
    this.baseUrl = (options.baseUrl ?? "https://generativelanguage.googleapis.com/v1beta").replace(/\/+$/, "");
    this.authHeader = options.authHeader ?? "x-goog-api-key";
    this.headers = options.headers ?? {};
    this.fetchFn = options.fetchImpl ?? fetch;
  }

  async generate(
    request: ModelRequest,
    options?: ModelGenerateOptions,
  ): Promise<ModelResponse> {
    const streaming = typeof options?.onDelta === "function";
    const body: Record<string, unknown> = {
      contents: toGeminiContents(request.messages),
      ...(request.cachedContent !== undefined ? { cachedContent: request.cachedContent } : {}),
    };
    if (request.systemInstructions) {
      body.systemInstruction = { parts: [{ text: request.systemInstructions }] };
    }
    if (request.tools.length > 0) {
      body.tools = [
        {
          functionDeclarations: request.tools.map((tool) => ({
            name: tool.name,
            description: tool.description,
            parameters: tool.inputSchema,
          })),
        },
      ];
    }
    if (request.toolChoice !== undefined) {
      body.toolConfig = {
        functionCallingConfig: {
          mode:
            request.toolChoice === "none"
              ? "NONE"
              : request.toolChoice === "required"
                ? "ANY"
                : "AUTO",
        },
      };
    }
    const generationConfig: Record<string, unknown> = {};
    if (request.temperature !== undefined) generationConfig.temperature = request.temperature;
    if (request.maxOutputTokens !== undefined) generationConfig.maxOutputTokens = request.maxOutputTokens;
    if (request.reasoningEffort !== undefined) {
      generationConfig.thinkingConfig = { thinkingLevel: request.reasoningEffort };
    }
    if (request.responseFormat) {
      generationConfig.responseMimeType = "application/json";
      generationConfig.responseSchema = request.responseFormat.schema;
    }
    if (Object.keys(generationConfig).length > 0) body.generationConfig = generationConfig;

    const action = streaming ? "streamGenerateContent?alt=sse" : "generateContent";
    const modelPath = request.model.startsWith("models/") ? request.model : `models/${request.model}`;
    const reqHeaders: Record<string, string> = {
      "content-type": "application/json",
      ...this.headers,
    };
    if (this.apiKey) reqHeaders[this.authHeader] = this.apiKey;

    let response: Response;
    try {
      response = await this.fetchFn(`${this.baseUrl}/${modelPath}:${action}`, {
        method: "POST",
        headers: reqHeaders,
        body: JSON.stringify(body),
        signal: options?.signal,
      });
    } catch (err) {
      if (options?.signal?.aborted) {
        throw new TerminalRunError("Google Gemini request aborted", undefined, err);
      }
      throw new RetryableOperationError("Google Gemini network error", undefined, err);
    }

    if (!response.ok) {
      const errText = await response.text().catch(() => "");
      if (response.status === 429 || response.status >= 500) {
        throw new RetryableOperationError(`Google Gemini HTTP ${response.status}`, {
          status: response.status,
          body: errText.slice(0, 500),
        });
      }
      throw new TerminalRunError(`Google Gemini HTTP ${response.status}: ${errText.slice(0, 500)}`);
    }

    if (!streaming) {
      const data = (await response.json()) as GeminiResponseBody;
      if (data.error) {
        throw new TerminalRunError(data.error.message ?? "Google Gemini returned error", {
          code: data.error.code,
        });
      }
      return this.extractResponse(data);
    }

    if (!response.body) {
      throw new TerminalRunError("Google Gemini streaming response had empty body");
    }

    let content = "";
    const toolCalls: ToolCallRequest[] = [];
    let finishReasonRaw: string | undefined;
    let usage: GeminiResponseBody["usageMetadata"] | undefined;
    let servedModel: string | undefined;
    let responseId: string | undefined;

    await consumeSseDataLines(response.body, (payload) => {
      const chunk = JSON.parse(payload) as GeminiResponseBody;
      if (chunk.error) {
        throw new RetryableOperationError(chunk.error.message ?? "Google Gemini stream error", {
          code: chunk.error.code,
        });
      }
      if (chunk.modelVersion) servedModel = chunk.modelVersion;
      if (chunk.responseId) responseId = chunk.responseId;
      if (chunk.usageMetadata) usage = chunk.usageMetadata;
      const cand = chunk.candidates?.[0];
      if (!cand) return;
      if (cand.finishReason) finishReasonRaw = cand.finishReason;
      for (const part of cand.content?.parts ?? []) {
        if ("text" in part && part.text) {
          content += part.text;
          options.onDelta!({ type: "text.delta", delta: part.text });
        } else if ("functionCall" in part) {
          const index = toolCalls.length;
          const callId = part.functionCall.id || `gemini_call_${index}`;
          options.onToolCallDelta?.({
            index,
            callId,
            name: part.functionCall.name,
            argumentsDelta: JSON.stringify(part.functionCall.args ?? {}),
          });
          toolCalls.push({
            callId,
            name: part.functionCall.name,
            arguments: part.functionCall.args ?? {},
          });
        }
      }
    });

    const inputTokens = usage?.promptTokenCount ?? 0;
    const outputTokens = usage?.candidatesTokenCount ?? 0;
    const reasoningTokens = usage?.thoughtsTokenCount;
    return {
      content,
      toolCalls,
      finishReason: normalizeGeminiFinishReason(finishReasonRaw, toolCalls.length > 0),
      usage: {
        inputTokens,
        outputTokens,
        totalTokens: usage?.totalTokenCount ?? inputTokens + outputTokens,
        ...usageCost(usage),
        cachedInputTokens: usage?.cachedContentTokenCount,
        ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
        ...(usage === undefined ? { usageReported: false } : {}),
      },
      ...(servedModel ? { servedModel } : {}),
      ...(responseId ? { responseId } : {}),
    };
  }

  private extractResponse(data: GeminiResponseBody): ModelResponse {
    let content = "";
    const toolCalls: ToolCallRequest[] = [];
    const cand = data.candidates?.[0];
    for (const part of cand?.content?.parts ?? []) {
      if ("text" in part && part.text) {
        content += part.text;
      } else if ("functionCall" in part) {
        toolCalls.push({
          callId: part.functionCall.id || `gemini_call_${toolCalls.length}`,
          name: part.functionCall.name,
          arguments: part.functionCall.args ?? {},
        });
      }
    }
    const inputTokens = data.usageMetadata?.promptTokenCount ?? 0;
    const outputTokens = data.usageMetadata?.candidatesTokenCount ?? 0;
    const reasoningTokens = data.usageMetadata?.thoughtsTokenCount;
    return {
      content,
      toolCalls,
      finishReason: normalizeGeminiFinishReason(cand?.finishReason, toolCalls.length > 0),
      usage: {
        inputTokens,
        outputTokens,
        totalTokens: data.usageMetadata?.totalTokenCount ?? inputTokens + outputTokens,
        ...usageCost(data.usageMetadata),
        cachedInputTokens: data.usageMetadata?.cachedContentTokenCount,
        ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
        ...(data.usageMetadata === undefined ? { usageReported: false } : {}),
      },
      ...(typeof data.modelVersion === "string" && data.modelVersion ? { servedModel: data.modelVersion } : {}),
      ...(typeof data.responseId === "string" && data.responseId ? { responseId: data.responseId } : {}),
    };
  }
}

export function createGoogleGeminiFetchAdapter(
  options: GoogleGeminiFetchOptions,
): GoogleGeminiFetchAdapter {
  return new GoogleGeminiFetchAdapter(options);
}
