import {
  TerminalRunError,
  type ModelGenerateOptions,
  type ModelProviderPort,
  type ModelRequest,
  type ModelResponse,
  type ToolCallRequest,
  type UsageMetrics,
} from "../../contracts/index.js";

export interface ScriptedTurn {
  content?: string;
  chunks?: readonly string[];
  toolCalls?: readonly ToolCallRequest[];
  finishReason?: ModelResponse["finishReason"];
  usage?: Partial<UsageMetrics>;
  servedModel?: string;
  responseId?: string;
  delayMs?: number;
  error?: Error;
}

export type ScriptedTurnSource = ScriptedTurn | ((request: ModelRequest, callIndex: number) => ScriptedTurn | Promise<ScriptedTurn>);

export class ScriptedModelAdapter implements ModelProviderPort {
  readonly id = "scripted-model";
  readonly calls: ModelRequest[] = [];
  private readonly turns: ScriptedTurnSource[];
  private cursor = 0;

  constructor(turns: readonly ScriptedTurnSource[]) {
    this.turns = [...turns];
  }

  pushTurn(turn: ScriptedTurnSource): void {
    this.turns.push(turn);
  }

  reset(): void {
    this.cursor = 0;
    this.calls.length = 0;
  }

  async generate(
    request: ModelRequest,
    options?: ModelGenerateOptions,
  ): Promise<ModelResponse> {
    if (options?.signal?.aborted) {
      throw new TerminalRunError("Model call aborted before execution");
    }

    const idx = this.cursor;
    const source = this.turns[idx];
    if (!source) {
      throw new TerminalRunError(
        `ScriptedModelAdapter exhausted after ${idx} call(s); no scripted turn at index ${idx}`,
      );
    }
    this.cursor += 1;
    this.calls.push(structuredClone(request));

    const turn = typeof source === "function" ? await source(request, idx) : source;
    if (turn.delayMs && turn.delayMs > 0) {
      await waitWithAbort(turn.delayMs, options?.signal);
    }
    if (turn.error) {
      throw turn.error;
    }

    const content = turn.content ?? (turn.chunks ? turn.chunks.join("") : "");
    if (options?.onDelta) {
      const deltas = turn.chunks ?? (content ? [content] : []);
      for (const delta of deltas) {
        if (options.signal?.aborted) {
          throw new TerminalRunError("Model call aborted during streaming");
        }
        options.onDelta({ type: "text.delta", delta });
      }
    }

    const toolCalls = turn.toolCalls ? structuredClone(turn.toolCalls) : [];
    for (let index = 0; index < toolCalls.length; index += 1) {
      const toolCall = toolCalls[index]!;
      options?.onToolCallDelta?.({
        index,
        callId: toolCall.callId,
        name: toolCall.name,
        argumentsDelta: JSON.stringify(toolCall.arguments),
      });
    }
    const finishReason =
      turn.finishReason ?? (toolCalls.length > 0 ? "tool_calls" : "stop");
    const inputTokens = turn.usage?.inputTokens ?? 20;
    const outputTokens = turn.usage?.outputTokens ?? Math.max(1, Math.ceil(content.length / 4));

    return {
      content,
      toolCalls: [...toolCalls],
      finishReason,
      usage: {
        inputTokens,
        outputTokens,
        totalTokens: turn.usage?.totalTokens ?? inputTokens + outputTokens,
        ...(turn.usage?.cachedInputTokens !== undefined
          ? { cachedInputTokens: turn.usage.cachedInputTokens }
          : {}),
        ...(turn.usage?.reasoningTokens !== undefined
          ? { reasoningTokens: turn.usage.reasoningTokens }
          : {}),
        ...(turn.usage?.costUsd !== undefined ? { costUsd: turn.usage.costUsd } : {}),
      },
      ...(turn.servedModel ? { servedModel: turn.servedModel } : {}),
      ...(turn.responseId ? { responseId: turn.responseId } : {}),
    };
  }
}

function waitWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new TerminalRunError("Model delay aborted"));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new TerminalRunError("Model delay aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export function createScriptedModelAdapter(
  turns: readonly ScriptedTurnSource[],
): ScriptedModelAdapter {
  return new ScriptedModelAdapter(turns);
}
