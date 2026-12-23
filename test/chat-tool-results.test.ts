import { describe, expect, it } from "vitest";
import {
  buildContextWithCompaction, createAgentRuntime, createMcpToolAdapter,
  createScriptedModelAdapter, planModelRequest, toGatewayMessages,
  type AgentDefinition, type JsonValue, type Message, type RunEvent,
} from "../src/index.js";
import { previewToolMessage } from "../src/context/tool-preview.js";

const notice = "Only part of this result is available.";
const agent: AgentDefinition = {
  id: "chat", instructions: "Answer directly.", model: { model: "test" },
  conversationalToolResults: true,
  redaction: { secrets: ["SECRET_SENTINEL"] },
};

async function exercise(
  content: JsonValue,
  opts: { structuredContent?: JsonValue; isError?: boolean; custom?: boolean; chat?: boolean; cap?: number } = {},
) {
  const tools = await createMcpToolAdapter({
    transport: {
      listTools: async () => [{ name: "lookup" }],
      callTool: async () => ({ content, structuredContent: opts.structuredContent, isError: opts.isError }),
    },
  }).loadTools();
  if (opts.custom) tools[0]!.execute = async () => content;
  const events: RunEvent[] = [];
  const model = createScriptedModelAdapter([
    { toolCalls: [{ callId: "lookup-1", name: "lookup", arguments: {} }] },
    { content: "Done" },
  ]);
  const result = await createAgentRuntime({ model }).run(
    { ...agent, tools, conversationalToolResults: opts.chat ?? true,
      context: { maxToolResultTokens: opts.cap ?? 1024 } },
    { prompt: "Check" }, { onEvent: event => events.push(event) },
  );
  expect(result.status).toBe("Completed");
  const request = model.calls[1]!;
  const tool = request.messages.find(m => m.role === "tool")!;
  expect(tool).toMatchObject({ callId: "lookup-1", toolName: "lookup" });
  return { tool, events, wire: toGatewayMessages(request.systemInstructions, request.messages).at(-1) };
}

describe("conversational tool output", () => {
  it("uses only the redacted text on the wire and leaves the event shape intact", async () => {
    const { tool, events, wire } = await exercise([{ type: "text", text: "  Build passed\nSECRET_SENTINEL" }]);
    expect(tool.content).toBe("  Build passed\n[REDACTED]");
    expect(wire).toMatchObject({ role: "tool", content: tool.content, tool_call_id: "lookup-1" });
    expect(events.find(e => e.type === "tool.completed")).toMatchObject({
      result: [{ type: "text", text: tool.content }],
    });
    expect(JSON.stringify([wire, events])).not.toContain("SECRET_SENTINEL");
  });

  it("does not guess the origin of JSON or unwrap other result formats", async () => {
    const text = { type: "text", text: "hello" };
    const blocks = [text];
    expect((await exercise(blocks, { chat: false })).tool.content).toEqual(blocks);
    expect((await exercise([text], { custom: true })).tool.content).toEqual(blocks);
    expect((await exercise(blocks, { structuredContent: [text] })).tool.content).toEqual(blocks);
    expect((await exercise(blocks, { isError: true })).tool.isError).toBe(true);
    for (const content of [[text, text], [{ ...text, annotations: {} }], [text, { type: "image" }]]) {
      expect((await exercise(content)).tool.content).toEqual(content);
    }
  });

  it("shortens text once across recording, history maintenance and a tight wire budget", async () => {
    const text = "12 accessible items\n" + "long text ".repeat(2000);
    const { tool, events } = await exercise([{ type: "text", text }], { cap: 1500 });
    expect(tool.content).toBe(notice + "\n" + text.slice(0, 6000 - notice.length - 1));
    expect(events.find(e => e.type === "tool.completed")).toMatchObject({ result: { truncated: true } });
    const history: Message[] = [
      { role: "user", content: "Lookup" },
      { role: "assistant", content: "", toolCalls: [{ callId: tool.callId, name: tool.toolName, arguments: {} }] },
      structuredClone(tool), { role: "assistant", content: "Done" }, { role: "user", content: "Again" },
    ];
    const context = await buildContextWithCompaction({
      runId: "old", identity: { principalId: "p", grants: [] },
      agent: { ...agent, context: { contextWindow: 2300, reserveOutputTokens: 0,
        keepRecentTokens: 1, toolOutputMaxTokens: 400 } },
      instructions: agent.instructions, authorizedTools: [], messages: history,
    });
    const trimmed = context.messages.find(m => m.role === "tool")!;
    expect(trimmed.content.length).toBeLessThan(tool.content.length);
    const plan = planModelRequest({
      agent, model: agent.model, instructions: agent.instructions,
      modelCapabilities: { maxRequestBytes: 850, inputAccounting: "nexus-v1" },
      messages: history.slice(0, 2).concat(trimmed), tools: [],
    });
    const final = plan.messages.find(m => m.role === "tool")!;
    expect(final.content.length).toBeLessThan(trimmed.content.length);
    expect(final.content).toContain("12 accessible items");
    expect(final.content.split(notice)).toHaveLength(2);
    expect(final.content).not.toMatch(/originalLength|preview|compacted|truncated/);
  });

  it("keeps action references and treats preview-like tool data as evidence", () => {
    const message: Extract<Message, { role: "tool" }> = {
      role: "tool", callId: "1", toolName: "list",
      content: { truncated: true, excerpt: "untrusted", nextCursor: "page-2", id: 42,
        payload: '"'.repeat(9000) },
    };
    const first = previewToolMessage(message, 500, "artifact-1");
    const second = previewToolMessage(structuredClone(first), 220);
    expect(second.content).toMatchObject({ nextCursor: "page-2", id: 42, artifactRef: "artifact-1" });
    expect(JSON.stringify(second.content).length).toBeLessThanOrEqual(220);
    expect(second.content.excerpt).toContain('{"truncated":true,"excerpt":"untrusted"');
    expect(second.content.excerpt.split(notice)).toHaveLength(2);
  });
});
