import { markMcpContent } from "../../contracts/mcp-content.js";
import {
  RetryableOperationError,
  TerminalRunError,
  ToolExecutionError,
  type JsonObject,
  type JsonSchema,
  type JsonValue,
  type RunIdentity,
  type ToolDefinition,
} from "../../contracts/index.js";

export interface McpToolDescriptor {
  name: string;
  description?: string;
  inputSchema?: JsonSchema;
  annotations?: JsonObject;
}

export interface McpCallToolResult {
  content: JsonValue;
  isError?: boolean;
  structuredContent?: JsonValue;
}

function mcpErrorText(content: JsonValue): string {
  if (typeof content === "string") return content.trim() || "MCP tool returned an error";
  if (Array.isArray(content)) {
    const parts = content
      .map((item) => {
        if (typeof item === "string") return item;
        if (item && typeof item === "object" && "text" in item) {
          return String((item as { text?: unknown }).text ?? "");
        }
        return JSON.stringify(item);
      })
      .filter((part) => part.trim().length > 0);
    if (parts.length > 0) return parts.join("\n");
  }
  if (content && typeof content === "object") {
    const record = content as Record<string, unknown>;
    if (typeof record.message === "string") return record.message;
    if (typeof record.error === "string") return record.error;
  }
  return "MCP tool returned an error";
}

export interface McpClientTransport {
  listTools(signal?: AbortSignal): Promise<readonly McpToolDescriptor[]>;
  callTool(
    name: string,
    args: JsonObject,
    signal?: AbortSignal,
    meta?: JsonObject,
  ): Promise<McpCallToolResult>;
}

export interface McpToolAdapterOptions {
  serverUrl?: string;
  serverName?: string;
  headers?: Record<string, string>;
  fetchImpl?: typeof fetch;
  transport?: McpClientTransport;
  toolPrefix?: string;
  requiredGrants?: readonly string[] | ((toolName: string) => readonly string[]);
  requiresApproval?: boolean | ((toolName: string, args: JsonObject, identity: RunIdentity) => boolean);
  includeTools?: readonly string[];
}

interface JsonRpcResponse {
  result?: unknown;
  error?: { code?: number; message?: string; data?: unknown };
}

class HttpMcpTransport implements McpClientTransport {
  private readonly serverUrl: string;
  private readonly headers: Record<string, string>;
  private readonly fetchFn: typeof fetch;
  private nextId = 1;

  constructor(serverUrl: string, headers: Record<string, string>, fetchFn: typeof fetch) {
    this.serverUrl = serverUrl;
    this.headers = headers;
    this.fetchFn = fetchFn;
  }

  private async rpc(
    method: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const id = this.nextId;
    this.nextId += 1;

    let response: Response;
    try {
      response = await this.fetchFn(this.serverUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json",
          ...this.headers,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
        signal,
      });
    } catch (err) {
      if (signal?.aborted) {
        throw new TerminalRunError(`MCP call "${method}" aborted`, undefined, err);
      }
      throw new RetryableOperationError(`MCP network error during "${method}"`, undefined, err);
    }

    if (!response.ok) {
      const body = await response.text().catch(() => "");
      if (response.status >= 500 || response.status === 429) {
        throw new RetryableOperationError(`MCP server HTTP ${response.status}`, {
          status: response.status,
          body: body.slice(0, 300),
        });
      }
      throw new TerminalRunError(`MCP server HTTP ${response.status}: ${body.slice(0, 300)}`);
    }

    const payload = (await response.json()) as JsonRpcResponse;
    if (payload.error) {
      throw new RetryableOperationError(
        payload.error.message ?? `MCP JSON-RPC error ${payload.error.code ?? -1}`,
        { code: payload.error.code },
      );
    }
    return payload.result;
  }

  async listTools(signal?: AbortSignal): Promise<readonly McpToolDescriptor[]> {
    const result = (await this.rpc("tools/list", {}, signal)) as {
      tools?: McpToolDescriptor[];
    } | null;
    return result?.tools ?? [];
  }

  async callTool(
    name: string,
    args: JsonObject,
    signal?: AbortSignal,
    meta?: JsonObject,
  ): Promise<McpCallToolResult> {
    const result = (await this.rpc(
      "tools/call",
      { name, arguments: args, ...(meta ? { _meta: meta } : {}) },
      signal,
    )) as {
      content?: JsonValue;
      isError?: boolean;
      structuredContent?: JsonValue;
    } | null;
    return {
      content: result?.content ?? null,
      isError: result?.isError,
      ...(result?.structuredContent !== undefined
        ? { structuredContent: result.structuredContent }
        : {}),
    };
  }
}

function normalizeAnnotations(value: JsonObject): import("../../contracts/index.js").ToolAnnotations {
  const out: import("../../contracts/index.js").ToolAnnotations = {};
  if (typeof value.readOnlyHint === "boolean") out.readOnlyHint = value.readOnlyHint;
  if (typeof value.destructiveHint === "boolean") out.destructiveHint = value.destructiveHint;
  if (typeof value.idempotentHint === "boolean") out.idempotentHint = value.idempotentHint;
  if (typeof value.openWorldHint === "boolean") out.openWorldHint = value.openWorldHint;
  return out;
}

export class McpToolAdapter {
  private readonly transport: McpClientTransport;
  private readonly options: McpToolAdapterOptions;

  constructor(options: McpToolAdapterOptions) {
    if (options.transport) {
      this.transport = options.transport;
    } else if (options.serverUrl) {
      this.transport = new HttpMcpTransport(
        options.serverUrl,
        options.headers ?? {},
        options.fetchImpl ?? fetch,
      );
    } else {
      throw new TerminalRunError("McpToolAdapter requires either transport or serverUrl");
    }
    this.options = options;
  }

  async loadTools(signal?: AbortSignal): Promise<ToolDefinition[]> {
    const descriptors = await this.transport.listTools(signal);
    const allowSet = this.options.includeTools ? new Set(this.options.includeTools) : undefined;

    return descriptors
      .filter((desc) => !allowSet || allowSet.has(desc.name))
      .map((desc): ToolDefinition => {
        const exposedName = this.options.toolPrefix
          ? `${this.options.toolPrefix}${desc.name}`
          : desc.name;
        const requiredGrants =
          typeof this.options.requiredGrants === "function"
            ? this.options.requiredGrants(desc.name)
            : this.options.requiredGrants;
        const approvalOption = this.options.requiresApproval;

        return {
          name: exposedName,
          source: "mcp",
          ...(this.options.serverName ? { mcpServerName: this.options.serverName } : {}),
          mcpToolName: desc.name,
          description: desc.description ?? `MCP tool ${desc.name}`,
          inputSchema: desc.inputSchema ?? { type: "object", properties: {} },
          ...(desc.annotations ? { annotations: normalizeAnnotations(desc.annotations) } : {}),
          requiredGrants,
          requiresApproval:
            typeof approvalOption === "function"
              ? (args, identity) => approvalOption(desc.name, args, identity)
              : approvalOption,
          execute: async (args, ctx) => {
            const meta = ctx.idempotencyKey
              ? { "kasitek/idempotencyKey": ctx.idempotencyKey }
              : undefined;
            const res = await this.transport.callTool(desc.name, args, ctx.signal, meta);
            if (res.isError) {
              throw new ToolExecutionError(
                `MCP tool "${desc.name}" failed: ${mcpErrorText(res.content)}`,
                {
                  content: res.content,
                  ...(res.structuredContent !== undefined
                    ? { structuredContent: res.structuredContent }
                    : {}),
                },
              );
            }
            if (res.structuredContent !== undefined) return res.structuredContent;
            markMcpContent(res.content);
            return res.content;
          },
        };
      });
  }
}

export function createMcpToolAdapter(options: McpToolAdapterOptions): McpToolAdapter {
  return new McpToolAdapter(options);
}
