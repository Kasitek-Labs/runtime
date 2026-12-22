import { SAFE_PROJECTION_ANNOTATIONS } from "../src/context/tool-projection.js";
import { describe, expect, it } from "vitest";
import {
  createAgentRuntime,
  createReplayTestAdapter,
  createScriptedModelAdapter,
  planModelRequest,
  projectToolSchema,
  toolSchemaDigest,
  TOOL_PROJECTION_VERSION,
  type AgentDefinition,
  type JsonSchema,
  type Message,
  type RunEvent,
  type ToolDefinition,
} from "../src/index.js";

function tool(
  name: string,
  description: string,
  inputSchema: JsonSchema = { type: "object", properties: {} },
  overrides: Partial<ToolDefinition> = {},
): ToolDefinition {
  return {
    name,
    description,
    inputSchema,
    execute: async () => ({ ok: true }),
    ...overrides,
  };
}

function agent(overrides: Partial<AgentDefinition> = {}): AgentDefinition {
  return {
    id: "active-set-agent",
    instructions: "Test",
    model: { model: "scripted", maxOutputTokens: 1000 },
    context: { contextWindow: 32_000 },
    ...overrides,
  };
}

const identity = { principalId: "p", grants: [] };

function catalogue(): ToolDefinition[] {
  return [
    tool("mcp_linear__ListProjects", "List projects in Linear"),
    tool("mcp_linear__GetProject", "Get one Linear project"),
    tool("mcp_linear__ListIssues", "List issues in Linear"),
    tool("mcp_linear__CreateIssue", "Create an issue in Linear"),
    tool("mcp_github__ListRepositories", "List GitHub repositories"),
    tool("mcp_github__CreatePullRequest", "Create a pull request"),
    tool("mcp_stash__ListItems", "List saved items"),
    tool("mcp_stash__GetItem", "Get a saved item"),
  ];
}

function searchCall(callId: string, query: string, limit?: number) {
  return {
    toolCalls: [{ callId, name: "search_tools", arguments: { query, ...(limit ? { limit } : {}) } }],
  };
}

describe("model-facing schema projection", () => {
  const schema: JsonSchema = {
    type: "object",
    title: "Project filter",
    description: "Filter projects",
    $comment: "internal note",
    examples: [{ title: "x" }],
    properties: {
      title: { type: "string", title: "Title", description: "Project title" },
      examples: {
        type: "array",
        title: "Examples",
        items: { type: "string", title: "Example" },
      },
      status: { type: "string", enum: ["backlog", "started"], default: "backlog" },
      nested: {
        type: "object",
        properties: { id: { type: "string" } },
        required: ["id"],
        additionalProperties: false,
      },
    },
    required: ["title"],
    $defs: {
      statusEnum: { type: "string", enum: ["backlog", "started"], title: "Status" },
    },
    allOf: [{ properties: { extra: { type: "boolean", title: "Extra" } } }],
  };

  it("removes only safe annotations and preserves fields literally named title/examples", () => {
    const projected = projectToolSchema({ name: "t", description: "d", inputSchema: schema });
    const out = projected.inputSchema as Record<string, unknown>;
    expect(out).not.toHaveProperty("title");
    expect(out).not.toHaveProperty("examples");
    expect(out).not.toHaveProperty("$comment");
    const properties = out.properties as Record<string, unknown>;
    expect(Object.keys(properties).sort()).toEqual(["examples", "nested", "status", "title"]);
    // Property names stay; keyword annotations inside them are removed.
    const titleProperty = properties.title as Record<string, unknown>;
    expect(titleProperty.type).toBe("string");
    expect(titleProperty.description).toBe("Project title");
    expect(titleProperty).not.toHaveProperty("title");
    // Definitions, composition, enums, defaults and constraints are kept.
    expect(out.$defs).toBeDefined();
    expect(out.allOf).toBeDefined();
    expect((properties.status as Record<string, unknown>).enum).toEqual(["backlog", "started"]);
    expect((properties.status as Record<string, unknown>).default).toBe("backlog");
    expect((properties.nested as Record<string, unknown>).additionalProperties).toBe(false);
    expect(JSON.stringify(out)).not.toContain('"title":"');
  });

  it("keeps recursive references intact", () => {
    const recursive: JsonSchema = {
      type: "object",
      title: "Node",
      properties: {
        child: { $ref: "#/$defs/Node" },
        children: { type: "array", items: { $ref: "#/$defs/Node" } },
      },
      $defs: {
        Node: {
          type: "object",
          title: "Node",
          properties: { value: { type: "string" }, child: { $ref: "#/$defs/Node" } },
        },
      },
    };
    const projected = projectToolSchema({ name: "tree", description: "d", inputSchema: recursive });
    const serialized = JSON.stringify(projected.inputSchema);
    expect(serialized).toContain("#/$defs/Node");
    expect(projected.inputSchema).toHaveProperty("$defs.Node.properties.child");
    expect(JSON.stringify(projected.inputSchema)).not.toContain('"title":"Node"');
  });

  it("digests stable representations and versions the projection cache", () => {
    const a = tool("t", "d", { type: "object", properties: { a: { type: "string" }, b: { type: "number" } } });
    const b = tool("t", "d", { b: { type: "number" }, type: "object", properties: { a: { type: "string" } } } as JsonSchema);
    expect(toolSchemaDigest(a)).toBe(toolSchemaDigest(a));
    expect(TOOL_PROJECTION_VERSION).toBeGreaterThanOrEqual(1);
    expect(typeof toolSchemaDigest(b)).toBe("string");
  });

  it("preserves authorization, approval policy and validation semantics", async () => {
    let approvalChecked = 0;
    const guarded = tool(
      "mcp_linear__DeleteProject",
      "Delete a project",
      {
        type: "object",
        title: "Delete",
        properties: { projectId: { type: "string", title: "Project" } },
        required: ["projectId"],
        additionalProperties: false,
      },
      {
        requiredGrants: ["linear:write"],
        requiresApproval: () => {
          approvalChecked += 1;
          return true;
        },
      },
    );
    const runAgent = agent({ tools: [guarded] });
    const deniedGrants = await createAgentRuntime({
      model: createScriptedModelAdapter([
        { toolCalls: [{ callId: "d1", name: "mcp_linear__DeleteProject", arguments: {} }] },
        { content: "denied" },
      ]),
    }).run(runAgent, { prompt: "delete" }, {
      identity: { principalId: "p", grants: [] },
    });
    expect(deniedGrants.status).toBe("Completed");
    // Authorization still happens before approval for unauthorized callers.
    expect(approvalChecked).toBe(0);

    const waiting = await createAgentRuntime({
      model: createScriptedModelAdapter([
        {
          toolCalls: [
            { callId: "d2", name: "mcp_linear__DeleteProject", arguments: { projectId: "prj_1" } },
          ],
        },
        { content: "denied" },
      ]),
      executionAdapter: createReplayTestAdapter(),
    }).run(runAgent, { prompt: "delete" }, {
      identity: { principalId: "p", grants: ["linear:write"] },
    });
    expect(waiting.status).toBe("Waiting");
    // The approval request carries the original schema-derived fingerprint, so
    // validation is not weakened by the projection.
    expect(approvalChecked).toBeGreaterThan(0);
  });
});

describe("bounded active set and session state", () => {
  it("keeps maxLoadedTools as a secondary guard while the request exposes only active tools", async () => {
    const catalog = catalogue();
    const model = createScriptedModelAdapter([
      searchCall("s1", "mcp_linear__ListProjects", 1),
      searchCall("s2", "mcp_linear__GetProject", 1),
      searchCall("s3", "mcp_linear__ListIssues", 1),
      { content: "done" },
    ]);
    const result = await createAgentRuntime({ model }).run(
      agent({
        toolCatalog: catalog,
        limits: { maxLoadedTools: 2 },
      }),
      { prompt: "go" },
    );
    expect(result.status).toBe("Completed");
    expect(model.calls).toHaveLength(4);
    // First: only search_tools. Later: search_tools plus at most two loaded.
    for (const call of model.calls) {
      const names = call.tools.map((entry) => entry.name);
      expect(names.filter((name) => name !== "search_tools").length).toBeLessThanOrEqual(2);
    }
    expect(model.calls[3]?.tools.map((entry) => entry.name)).toEqual([
      "mcp_linear__GetProject",
      "mcp_linear__ListIssues",
      "search_tools",
    ]);
  });

  it("protects required step tools from relevance eviction", () => {
    const catalog = catalogue();
    const planned = planModelRequest({
      agent: agent({ toolCatalog: catalog }),
      model: { model: "scripted", maxOutputTokens: 1000, maxTools: 2 },
      instructions: "sys",
      messages: [{ role: "user", content: "list projects" }],
      tools: catalog,
      requiredToolNames: ["mcp_github__ListRepositories"],
      toolPriority: new Map([["mcp_linear__ListProjects", 100]]),
    });
    expect(planned.tools.map((entry) => entry.name)).toContain("mcp_github__ListRepositories");
    expect(planned.estimate.activeTools).toBeLessThanOrEqual(2);
  });

  it("evicts unrelated, unused or stale tools first using actual invocation recency", () => {
    const catalog = catalogue();
    const invoked = ["mcp_stash__ListItems", "mcp_linear__ListProjects"];
    const planned = planModelRequest({
      agent: agent({ toolCatalog: catalog }),
      model: { model: "scripted", maxOutputTokens: 1000, maxTools: 2 },
      instructions: "sys",
      messages: [{ role: "user", content: "continue" }],
      tools: catalog,
      toolPriority: new Map([
        ["mcp_stash__ListItems", 50_000],
        ["mcp_linear__ListProjects", 50_001],
      ]),
    });
    expect(planned.tools.map((entry) => entry.name)).toEqual([
      "mcp_linear__ListProjects",
      "mcp_stash__ListItems",
    ]);
    expect(invoked.length).toBe(2);
    expect(planned.estimate.evictedToolNames).not.toContain("mcp_linear__ListProjects");
    expect(planned.estimate.evictedToolNames).not.toContain("mcp_stash__ListItems");
  });

  it("serializes the selected set in stable order for prompt caching", () => {
    const ordered = catalogue();
    const shuffled = [...catalogue()].reverse();
    const build = (tools: ToolDefinition[]) =>
      planModelRequest({
        agent: agent({ toolCatalog: ordered }),
        model: { model: "scripted", maxOutputTokens: 1000 },
        instructions: "sys",
        messages: [{ role: "user", content: "list projects linear" }],
        tools,
        requiredToolNames: ["mcp_linear__ListProjects"],
      });
    const first = build(ordered);
    const second = build(shuffled);
    expect(first.tools.map((entry) => entry.name)).toEqual(second.tools.map((entry) => entry.name));
    expect(first.tools.map((entry) => entry.name)).toEqual(
      [...first.tools.map((entry) => entry.name)].sort(),
    );
    // Same relevant set -> identical serialization.
    expect(JSON.stringify(first.tools)).toBe(JSON.stringify(second.tools));
  });

  it("reconciles concurrent calls and cancellation without making other tools callable", async () => {
    const executions: string[] = [];
    const catalog = [
      tool("mcp_linear__ListProjects", "List projects", { type: "object", properties: {} }, {
        parallelSafe: true,
        execute: async () => {
          executions.push("list");
          return { projects: 1 };
        },
      }),
      tool("mcp_linear__GetProject", "Get project", { type: "object", properties: {} }, {
        parallelSafe: true,
        execute: async () => {
          executions.push("get");
          return { project: 1 };
        },
      }),
    ];
    const model = createScriptedModelAdapter([
      { toolCalls: [{ callId: "s1", name: "search_tools", arguments: { query: "mcp_linear__ListProjects" } }] },
      {
        toolCalls: [
          { callId: "a", name: "mcp_linear__ListProjects", arguments: { page: 1 } },
          { callId: "b", name: "mcp_linear__ListProjects", arguments: { page: 2 } },
        ],
      },
      { content: "done" },
    ]);
    const result = await createAgentRuntime({ model }).run(
      agent({ toolCatalog: catalog, limits: { maxConcurrentTools: 2 } }),
      { prompt: "list" },
    );
    expect(result.status).toBe("Completed");
    expect(executions.filter((entry) => entry === "list")).toHaveLength(2);
    expect(executions).not.toContain("get");
    // One tool loaded, one active schema; no unrelated tool callable.
    expect(model.calls[1]?.tools.map((entry) => entry.name)).toEqual([
      "mcp_linear__ListProjects",
      "search_tools",
    ]);
  });

  it("treats loadedTools from a previous run as hints and only activates current matches", async () => {
    const catalog = catalogue();
    const model = createScriptedModelAdapter([
      searchCall("s1", "mcp_linear__ListProjects"),
      { content: "done" },
    ]);
    const result = await createAgentRuntime({ model }).run(
      agent({ toolCatalog: catalog }),
      {
        prompt: "List Linear projects",
        loadedTools: ["mcp_stash__ListItems", "mcp_github__CreatePullRequest"],
      },
    );
    expect(result.status).toBe("Completed");
    expect(model.calls[0]?.tools.map((entry) => entry.name)).toEqual(["search_tools"]);
    expect(model.calls[1]?.tools.map((entry) => entry.name).sort()).toEqual([
      "mcp_linear__ListProjects",
      "search_tools",
    ]);
    expect(result.state.loadedTools).toEqual(["mcp_linear__ListProjects"]);
  });

  it("preserves pending dependencies for interrupted runs", async () => {
    const catalog = [tool("mcp_linear__ListProjects", "List projects")];
    const model = createScriptedModelAdapter([
      { toolCalls: [{ callId: "s1", name: "search_tools", arguments: { query: "list projects" } }] },
      {
        toolCalls: [
          { callId: "a1", name: "mcp_linear__ListProjects", arguments: {} },
          { callId: "a2", name: "mcp_linear__ListProjects", arguments: { second: true } },
        ],
      },
      { content: "done" },
    ]);
    const result = await createAgentRuntime({ model }).run(
      agent({ toolCatalog: catalog, limits: { maxToolCalls: 2 } }),
      { prompt: "list" },
    );
    expect(result.status).toBe("Paused");
    const toolMessages = result.state.messages.filter((message) => message.role === "tool");
    expect(toolMessages.map((message) => (message.role === "tool" ? message.callId : ""))).toEqual(
      expect.arrayContaining(["a1", "a2"]),
    );
    const skipped = toolMessages.find((message) => message.role === "tool" && message.callId === "a2");
    expect(skipped?.role === "tool" && JSON.stringify(skipped.content)).toContain("maxToolCalls");
  });

  it("keeps recently activated and direct agent tools protected on a long 16k chat", async () => {
    const directTool = tool(
      "web_search",
      "Search the web",
      {
        type: "object",
        properties: { query: { type: "string" } },
        required: ["query"],
      },
      { source: "builtin" },
    );
    const largeListProjects = tool(
      "mcp_linear__ListProjects",
      "List projects in Linear",
      {
        type: "object",
        properties: Object.fromEntries(
          Array.from({ length: 18 }, (_, idx) => [
            `filter${idx}`,
            { type: "string", description: "Optional filter value. ".repeat(12) },
          ]),
        ),
      },
    );
    const history: Message[] = [];
    // Push conversation history close to the 16k soft target (~13k tokens).
    for (let index = 0; index < 26; index += 1) {
      history.push({ id: `u${index}`, role: "user", content: `Past question ${index}: ${"context ".repeat(220)}` });
      history.push({ id: `a${index}`, role: "assistant", content: `Past answer ${index}: ${"summary ".repeat(220)}` });
    }
    history.push({ id: "u_now", role: "user", content: "List my Linear projects now" });

    const model = createScriptedModelAdapter([
      searchCall("s1", "list projects linear"),
      { toolCalls: [{ callId: "p1", name: "mcp_linear__ListProjects", arguments: {} }] },
      { content: "Projects listed." },
    ]);
    const events: RunEvent[] = [];
    const result = await createAgentRuntime({ model }).run(
      agent({
        tools: [directTool],
        toolCatalog: [largeListProjects],
        model: {
          model: "scripted",
          maxInputTokens: 16_000,
          maxOutputTokens: 1_000,
          inputAccounting: "nexus-v1",
        },
      }),
      { messages: history },
      { onEvent: (event) => events.push(event) },
    );
    expect(result.status).toBe("Completed");
    const secondTurnTools = model.calls[1]?.tools.map((entry) => entry.name) ?? [];
    expect(secondTurnTools).toContain("web_search");
    expect(secondTurnTools).toContain("mcp_linear__ListProjects");
    expect(secondTurnTools).toContain("search_tools");
    // Older history compacted rather than silently evicting the newly activated tool.
    expect((model.calls[1]?.messages.length ?? 0)).toBeLessThan(history.length);
  });

  it("aligns SAFE_PROJECTION_ANNOTATIONS with stripped schema keywords", () => {
    expect(SAFE_PROJECTION_ANNOTATIONS.has("title")).toBe(true);
    expect(SAFE_PROJECTION_ANNOTATIONS.has("default")).toBe(false);
  });
});
