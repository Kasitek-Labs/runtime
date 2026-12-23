import { describe, expect, it } from "vitest";
import {
  createAgentRuntime,
  createMcpToolAdapter,
  createReplayTestAdapter,
  createScriptedModelAdapter,
  searchToolCatalog,
  type AgentDefinition,
  type ToolDefinition,
} from "../src/index.js";

function agent(overrides: Partial<AgentDefinition> = {}): AgentDefinition {
  return {
    id: "catalog-agent",
    instructions: "Test",
    model: { model: "scripted", maxOutputTokens: 1000 },
    context: { contextWindow: 10_000 },
    ...overrides,
  };
}

function tool(name: string, description: string, execute?: ToolDefinition["execute"]): ToolDefinition {
  return {
    name,
    description,
    inputSchema: { type: "object", properties: {} },
    execute: execute ?? (async () => ({ ok: true })),
  };
}

describe("tool catalog", () => {
  it("loads matching tools on demand and exposes them on the next turn", async () => {
    let executions = 0;
    const catalog = [
      tool("mcp_linear__list_projects", "List projects in the Linear workspace", async () => {
        executions += 1;
        return { projects: [] };
      }),
      tool("mcp_stash__list_items", "List saved items in Stash"),
    ];
    const model = createScriptedModelAdapter([
      {
        toolCalls: [
          {
            callId: "s1",
            name: "search_tools",
            arguments: { query: "linear projects" },
          },
        ],
      },
      {
        toolCalls: [
          {
            callId: "c1",
            name: "mcp_linear__list_projects",
            arguments: {},
          },
        ],
      },
      { content: "done" },
    ]);

    const result = await createAgentRuntime({ model }).run(
      agent({ toolCatalog: catalog }),
      { prompt: "go" },
    );

    expect(result.status).toBe("Completed");
    expect(executions).toBe(1);
    const firstTools = model.calls[0]?.tools.map((entry) => entry.name) ?? [];
    const secondTools = model.calls[1]?.tools.map((entry) => entry.name) ?? [];
    expect(firstTools).toContain("search_tools");
    expect(firstTools).not.toContain("mcp_linear__list_projects");
    expect(secondTools).toContain("mcp_linear__list_projects");
    expect(secondTools).not.toContain("mcp_stash__list_items");
  });

  it("tells the model to search when a catalog tool is not loaded", async () => {
    const catalog = [tool("mcp_linear__list_projects", "List projects in Linear")];
    const model = createScriptedModelAdapter([
      {
        toolCalls: [
          {
            callId: "c1",
            name: "mcp_linear__list_projects",
            arguments: {},
          },
        ],
      },
      { content: "done" },
    ]);

    const result = await createAgentRuntime({ model }).run(
      agent({ toolCatalog: catalog }),
      { prompt: "go" },
    );

    expect(result.status).toBe("Completed");
    const toolMessages = model.calls[1]?.messages ?? [];
    expect(
      toolMessages.some((message) =>
        JSON.stringify(message.content).includes("exists but is not loaded"),
      ),
    ).toBe(true);
    expect(
      toolMessages.some((message) =>
        JSON.stringify(message.content).includes("search_tools"),
      ),
    ).toBe(true);
  });

  it("runs the same call after search_tools activates a previously unloaded tool", async () => {
    // Regression: an "is not loaded" preflight error used to be cached by the
    // call identity, so once the model activated the tool through search_tools
    // the identical retry was answered "This exact call already ran" and the
    // tool never executed. Recoverable discovery errors must not be cached.
    let executions = 0;
    const catalog = [
      tool("mcp_linear__list_projects", "List projects in the Linear workspace", async () => {
        executions += 1;
        return { totalCount: 16, projects: [] };
      }),
    ];
    const ops = { name: "mcp_linear__list_projects", arguments: {} };
    const model = createScriptedModelAdapter([
      { toolCalls: [{ callId: "c1", ...ops }] },
      { toolCalls: [{ callId: "s1", name: "search_tools", arguments: { query: "list projects linear" } }] },
      { toolCalls: [{ callId: "c2", ...ops }] },
      { content: "You have 16 projects." },
    ]);

    const result = await createAgentRuntime({ model }).run(
      agent({ toolCatalog: catalog }),
      { prompt: "how many projects?" },
    );

    expect(result.status).toBe("Completed");
    expect(executions).toBe(1);
    expect(result.output).toContain("16 projects");
    const repeated = (model.calls.at(-1)?.messages ?? []).filter((message) =>
      JSON.stringify(message.content).includes("already ran"),
    );
    expect(repeated).toHaveLength(0);
  });

  it("does not expose unauthorized catalog tools in search results", async () => {
    const catalog = [
      tool("mcp_linear__list_projects", "List projects in Linear"),
      tool("mcp_linear__delete_project", "Delete a Linear project"),
    ];
    catalog[1]!.requiredGrants = ["linear:write"];
    const model = createScriptedModelAdapter([
      {
        toolCalls: [
          {
            callId: "s1",
            name: "search_tools",
            arguments: { query: "linear project" },
          },
        ],
      },
      { content: "done" },
    ]);

    const result = await createAgentRuntime({
      model,
      identity: { tenantId: "t", principalId: "p", grants: [] },
    }).run(agent({ toolCatalog: catalog }), { prompt: "go" });

    expect(result.status).toBe("Completed");
    const toolMessages = model.calls[1]?.messages.filter((message) => message.role === "tool") ?? [];
    const searchResult = toolMessages.at(-1);
    expect(searchResult).toBeTruthy();
    expect(JSON.stringify(searchResult?.content)).toContain("list_projects");
    expect(JSON.stringify(searchResult?.content)).not.toContain("delete_project");
  });

  it("caps how many catalog tools can be loaded in one run", async () => {
    const catalog = [
      tool("mcp_linear__list_projects", "List projects"),
      tool("mcp_linear__list_issues", "List issues"),
      tool("mcp_linear__list_teams", "List teams"),
    ];
    const model = createScriptedModelAdapter([
      {
        toolCalls: [
          {
            callId: "s1",
            name: "search_tools",
            arguments: { query: "mcp_linear" },
          },
        ],
      },
      { content: "done" },
    ]);

    const result = await createAgentRuntime({ model }).run(
      agent({
        toolCatalog: catalog,
        limits: { maxLoadedTools: 1 },
      }),
      { prompt: "go" },
    );

    expect(result.status).toBe("Completed");
    const loaded = model.calls[1]?.tools
      .map((entry) => entry.name)
      .filter((name) => name.startsWith("mcp_linear__"));
    expect(loaded).toHaveLength(1);
  });

  it("evicts the least recently used catalog tool when the cap is reached", async () => {
    let trashExecutions = 0;
    const catalog = [
      tool("mcp_stash__get_item", "Get a saved item"),
      tool("mcp_stash__list_items", "List saved items"),
      tool("mcp_stash__trash_item", "Move a saved item to trash", async () => {
        trashExecutions += 1;
        return { trashed: true };
      }),
    ];
    const search = (callId: string, query: string) => ({
      toolCalls: [{ callId, name: "search_tools", arguments: { query, limit: 1 } }],
    });
    const model = createScriptedModelAdapter([
      search("s1", "mcp_stash__get_item"),
      search("s2", "mcp_stash__list_items"),
      search("s3", "mcp_stash__trash_item"),
      { toolCalls: [{ callId: "t1", name: "mcp_stash__trash_item", arguments: {} }] },
      { content: "done" },
    ]);

    const result = await createAgentRuntime({ model }).run(
      agent({
        toolCatalog: catalog,
        limits: { maxLoadedTools: 2 },
      }),
      { prompt: "delete the test item" },
    );

    expect(result.status).toBe("Completed");
    expect(trashExecutions).toBe(1);
    const toolsAfterEviction = model.calls[3]?.tools.map((entry) => entry.name) ?? [];
    expect(toolsAfterEviction).toContain("mcp_stash__list_items");
    expect(toolsAfterEviction).toContain("mcp_stash__trash_item");
    expect(toolsAfterEviction).not.toContain("mcp_stash__get_item");
    const loadedTools = result.status === "Completed" ? result.state.loadedTools : [];
    expect(loadedTools).toEqual(
      expect.arrayContaining(["mcp_stash__list_items", "mcp_stash__trash_item"]),
    );
    expect(loadedTools).not.toContain("mcp_stash__get_item");
  });

  it("keeps a 200-tool catalog out of the initial model request", async () => {
    const catalog = Array.from({ length: 200 }, (_, index) =>
      tool(`mcp_server__tool_${index}`, `Tool ${index}`),
    );
    const model = createScriptedModelAdapter([{ content: "done" }]);
    const result = await createAgentRuntime({ model }).run(
      agent({ toolCatalog: catalog }),
      { prompt: "go" },
    );
    expect(result.status).toBe("Completed");
    const firstTools = model.calls[0]?.tools.map((entry) => entry.name) ?? [];
    expect(firstTools).toEqual(["search_tools"]);
  });

  it("uses a reason-aware fallback when wrap-up returns empty", async () => {
    let executions = 0;
    const echo = tool("echo", "Echo", async (args) => {
      executions += 1;
      return args;
    });
    const model = createScriptedModelAdapter([
      { toolCalls: [{ callId: "c1", name: "echo", arguments: { value: "same" } }] },
      { toolCalls: [{ callId: "c2", name: "echo", arguments: { value: "same" } }] },
      { toolCalls: [{ callId: "c3", name: "echo", arguments: { value: "same" } }] },
      { content: "" },
    ]);
    const result = await createAgentRuntime({ model }).run(
      agent({ tools: [echo] }),
      { prompt: "go" },
    );
    expect(result.status).toBe("Completed");
    expect(executions).toBe(1);
    expect(result.status === "Completed" ? result.finishReason : undefined).toBe("budget");
    expect(result.status === "Completed" ? result.output : "").toContain("tool-call limit");
  });

  it("surfaces read tools for cleanup-style queries", () => {
    const catalog = [
      tool("mcp_stash__list_items", "Browse saved links, notes, ideas and PDFs"),
      tool("mcp_stash__update_item", "Edit an item using its current revision"),
      tool("mcp_stash__archive_item", "Set whether an item is archived"),
      tool("mcp_stash__bulk_update_todos", "Apply one explicit action to owned tasks"),
    ];
    const matches = searchToolCatalog(
      catalog,
      "clean up stash",
      { tenantId: "t", principalId: "p", grants: [] },
      5,
    );
    expect(matches.map((entry) => entry.name)).toContain("mcp_stash__list_items");
    expect(matches.map((entry) => entry.name)).toContain("mcp_stash__archive_item");
  });

  it("resumes an approval for a tool loaded from the catalog", async () => {
    let refunds = 0;
    const catalog = [
      tool("mcp_billing__issue_refund", "Issue a refund for an order", async () => {
        refunds += 1;
        return { refunded: true };
      }),
    ];
    catalog[0]!.requiresApproval = true;
    const model = createScriptedModelAdapter([
      { toolCalls: [{ callId: "s1", name: "search_tools", arguments: { query: "issue refund" } }] },
      { toolCalls: [{ callId: "a1", name: "mcp_billing__issue_refund", arguments: {} }] },
      { content: "Refund completed." },
    ]);
    const replay = createReplayTestAdapter();
    const runtime = createAgentRuntime({ model, executionAdapter: replay });
    const waiting = await runtime.run(
      agent({ toolCatalog: catalog }),
      { runId: "run-catalog-approval", prompt: "refund" },
    );
    expect(waiting.status).toBe("Waiting");
    if (waiting.status !== "Waiting") throw new Error("Expected Waiting");
    replay.supplyApproval(waiting.pendingApprovals[0]!.opId, { approved: true });
    const resumed = await runtime.resume(agent({ toolCatalog: catalog }), waiting.state);
    expect(resumed.status).toBe("Completed");
    expect(refunds).toBe(1);
  });

  it("returns the real MCP validation message to the model", async () => {
    const adapter = createMcpToolAdapter({
      transport: {
        listTools: async () => [
          {
            name: "list_projects",
            description: "List projects",
            inputSchema: { type: "object", properties: {} },
          },
        ],
        callTool: async () => ({
          content: [{ type: "text", text: "limit must be <= 50" }],
          isError: true,
        }),
      },
    });
    const [definition] = await adapter.loadTools();
    expect(definition).toBeTruthy();
    await expect(
      definition!.execute(
        {},
        {
          runId: "r",
          turn: 1,
          callId: "c",
          identity: { tenantId: "t", principalId: "p", grants: [] },
          signal: new AbortController().signal,
        },
      ),
    ).rejects.toThrow(/limit must be <= 50/);
  });
});
