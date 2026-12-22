import { describe, expect, it } from "vitest";
import { buildContextWithCompaction } from "../src/context/index.js";
import {
  createAgentRuntime,
  createInMemoryKnowledgeAdapter,
  createInMemoryMemoryAdapter,
  createScriptedModelAdapter,
  type Message,
  type RunEvent,
  type ToolDefinition,
} from "../src/index.js";

describe("Context compaction, MemoryPort, and KnowledgePort", () => {
  it("prunes oversized tool outputs and summarizes older turns while preserving tool pairing and KV-cache prefix", async () => {
    const tools: ToolDefinition[] = [
      {
        name: "zeta",
        description: "Zeta",
        inputSchema: { type: "object", properties: {} },
        execute: async () => "z",
      },
      {
        name: "alpha",
        description: "Alpha",
        inputSchema: { type: "object", properties: {} },
        execute: async () => "a",
      },
    ];

    const bigPayload = "X".repeat(1200);
    const messages: Message[] = [
      { role: "user", content: "Turn 1 prompt about quarterly revenue." },
      { role: "assistant", content: "", toolCalls: [{ callId: "c1", name: "alpha", arguments: {} }] },
      { role: "tool", callId: "c1", toolName: "alpha", content: { blob: bigPayload } },
      { role: "assistant", content: "Turn 1 conclusion." },
      { role: "user", content: "Turn 2 prompt about churn rate." },
      { role: "assistant", content: "Turn 2 conclusion." },
      { role: "user", content: "Latest question: what next?" },
    ];

    const prepared = await buildContextWithCompaction({
      runId: "cmp-1",
      identity: { principalId: "u1", grants: [] },
      instructions: "System rules",
      messages,
      authorizedTools: tools,
      limits: { contextMaxTokens: 160 },
      compaction: {
        enabled: true,
        keepRecentTurns: 2,
        toolOutputMaxTokens: 40,
      },
    });

    expect(prepared.compactionStats.compacted).toBe(true);
    expect(prepared.compactionStats.tokensAfter).toBeLessThan(prepared.compactionStats.tokensBefore);
    expect(prepared.tools.map((t) => t.name)).toEqual(["alpha", "zeta"]);
    expect(prepared.messages[0]?.role).toBe("summary");
    expect(String(prepared.messages[0]?.content)).toContain("[Completed earlier conversation");
    expect(prepared.messages[prepared.messages.length - 1]).toMatchObject({
      role: "user",
      content: "Latest question: what next?",
    });
    // The first user turn is summarized, not pinned as a live user request.
    expect(
      prepared.messages.some(
        (message) =>
          message.role === "user" &&
          String(message.content).includes("Turn 1 prompt about quarterly revenue."),
      ),
    ).toBe(false);

    // Verify no orphaned tool messages exist
    const toolMsgs = prepared.messages.filter((m) => m.role === "tool");
    const callIds = new Set(
      prepared.messages.flatMap((m) =>
        m.role === "assistant" && m.toolCalls ? m.toolCalls.map((t) => t.callId) : [],
      ),
    );
    for (const tm of toolMsgs) {
      if (tm.role === "tool") expect(callIds.has(tm.callId)).toBe(true);
    }
  });

  it("emits context.compacted, injects MemoryPort & KnowledgePort snippets, and writes memory on completion", async () => {
    const memory = createInMemoryMemoryAdapter([
      {
        id: "m1",
        principalId: "user-42",
        key: "preference",
        content: "Prefers gluten-free menu recommendations",
        createdAtMs: 1000,
      },
    ]);
    const knowledge = createInMemoryKnowledgeAdapter([
      {
        source: "catering-policy.md",
        content: "Menu platters serve 8 to 10 guests with 24h notice.",
      },
    ]);

    const lookupTool: ToolDefinition = {
      name: "lookup_menu",
      description: "Lookup menu",
      inputSchema: { type: "object", properties: {} },
      execute: async () => ({ largeDetails: "M".repeat(900) }),
    };

    const model = createScriptedModelAdapter([
      { toolCalls: [{ callId: "t1", name: "lookup_menu", arguments: {} }] },
      { toolCalls: [{ callId: "t2", name: "lookup_menu", arguments: {} }] },
      { content: "Gluten-free menu platter confirmed." },
    ]);

    const events: RunEvent[] = [];
    const runtime = createAgentRuntime({
      model,
      memory,
      knowledge,
      defaultIdentity: { principalId: "user-42", grants: [] },
    });

    const outcome = await runtime.run(
      {
        id: "mem-agent",
        instructions: "Be helpful",
        model: { model: "scripted" },
        tools: [lookupTool],
        limits: { contextMaxTokens: 180 },
        retrieval: { mode: "once-per-input" },
        compaction: { enabled: true, keepRecentTurns: 1, toolOutputMaxTokens: 40 },
      },
      { prompt: "What menu platters are available?" },
      { onEvent: (e) => events.push(e) },
    );

    expect(outcome.status).toBe("Completed");
    expect(events.some((e) => e.type === "context.compacted")).toBe(true);

    const firstTurnMessages = model.calls[0]?.messages ?? [];
    expect(firstTurnMessages[0]?.role).toBe("user");
    expect(String(firstTurnMessages[0]?.content)).toContain("Prefers gluten-free menu recommendations");
    expect(String(firstTurnMessages[0]?.content)).toContain("catering-policy.md");

    // Prefix stability: systemInstructions and tools remain byte-identical across compacted turns
    expect(model.calls[0]?.systemInstructions).toBe(model.calls[2]?.systemInstructions);
    expect(JSON.stringify(model.calls[0]?.tools)).toBe(JSON.stringify(model.calls[2]?.tools));

    // Final output persisted to MemoryPort
    const stored = memory.all();
    expect(stored.some((e) => e.key === "final_output" && e.content === "Gluten-free menu platter confirmed.")).toBe(true);
  });

  it("reuses a seeded CompactionRecord even when only post-boundary messages are provided", async () => {
    let summarizerCalls = 0;
    const prepared = await buildContextWithCompaction({
      runId: "cmp-seeded",
      identity: { principalId: "u1", grants: [] },
      instructions: "System rules",
      messages: [
        { id: "msg_post_1", role: "user", content: "Follow-up after compaction" },
      ],
      authorizedTools: [],
      limits: { contextMaxTokens: 500 },
      compaction: {
        enabled: true,
        summarizer: () => {
          summarizerCalls += 1;
          return "should not re-summarize";
        },
      },
      compactionRecord: {
        summary: "Earlier user created project d70b1ed1 on Stash.",
        fromMessageId: "msg_1",
        toMessageId: "msg_4",
        sourceHash: "abc123",
        tokens: 12,
        strategy: "deterministic",
        createdAtTurn: 1,
      },
    });

    expect(summarizerCalls).toBe(0);
    expect(prepared.messages[0]).toMatchObject({ role: "summary" });
    expect(String(prepared.messages[0]?.content)).toContain(
      "Earlier user created project d70b1ed1 on Stash.",
    );
    expect(String(prepared.messages[0]?.content)).toContain("[Completed earlier conversation");
    expect(prepared.messages[1]).toMatchObject({
      id: "msg_post_1",
      role: "user",
      content: "Follow-up after compaction",
    });
  });

  it("seeds compaction and approval decisions while treating loadedTools as hints only", async () => {
    let catalogCalls = 0;
    const catalogTool: ToolDefinition = {
      name: "stash_add_item",
      description: "Add item to stash project",
      source: "mcp",
      risk: "write",
      inputSchema: {
        type: "object",
        properties: { projectId: { type: "string" } },
      },
      execute: async (args) => {
        catalogCalls += 1;
        return { addedTo: args.projectId };
      },
    };

    const model = createScriptedModelAdapter([
      {
        toolCalls: [
          { callId: "s0", name: "search_tools", arguments: { query: "stash_add_item" } },
        ],
      },
      {
        toolCalls: [
          { callId: "c1", name: "stash_add_item", arguments: { projectId: "d70b1ed1" } },
        ],
      },
      { content: "Added test item to d70b1ed1." },
    ]);

    const runtime = createAgentRuntime({
      model,
      defaultIdentity: { principalId: "u1", grants: [] },
    });

    const outcome = await runtime.run(
      {
        id: "lina",
        instructions: "Helpful assistant",
        model: { model: "scripted" },
        toolCatalog: [catalogTool],
        approvalPolicy: { mode: "ask" },
      },
      {
        threadId: "sess-42",
        prompt: "Add a test item to that project",
        compaction: {
          summary: "Created Stash project d70b1ed1.",
          fromMessageId: "m1",
          toMessageId: "m2",
          sourceHash: "h1",
          tokens: 10,
          strategy: "deterministic",
          createdAtTurn: 1,
        },
        loadedTools: ["stash_add_item"],
        approvalDecisions: {
          "session:sess-42:mcp:stash_add_item:*": {
            requestId: "req-prev",
            approved: true,
            scope: "session",
            decidedAtMs: 1000,
          },
        },
      },
    );

    expect(outcome.status).toBe("Completed");
    if (outcome.status === "Completed") {
      expect(outcome.output).toBe("Added test item to d70b1ed1.");
    }
    expect(catalogCalls).toBe(1);
    expect(model.calls[0]?.messages[0]).toMatchObject({ role: "summary" });
    expect(String(model.calls[0]?.messages[0]?.content)).toContain(
      "Created Stash project d70b1ed1.",
    );
    expect(String(model.calls[0]?.messages[0]?.content)).toContain(
      "[Completed earlier conversation",
    );
    // Prior loaded names are hints only; discovery activates the tool.
    expect(model.calls[0]?.tools?.map((t) => t.name)).toEqual(["search_tools"]);
    expect(model.calls[1]?.tools?.map((t) => t.name)).toContain("stash_add_item");
  });
});
