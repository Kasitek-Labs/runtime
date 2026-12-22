import { describe, expect, it } from "vitest";
import {
  createAgentRuntime,
  createScriptedModelAdapter,
  createToolSearchTool,
  rankToolCatalog,
  searchToolCatalog,
  splitIdentifier,
  type AgentDefinition,
  type JsonSchema,
  type ToolDefinition,
} from "../src/index.js";

const identity = { principalId: "p", grants: [] };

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

function linearCatalog(): ToolDefinition[] {
  return [
    tool("mcp_linear__ListProjects", "List projects in the Linear workspace"),
    tool("mcp_linear__GetProject", "Get one Linear project", {
      type: "object",
      properties: { projectId: { type: "string" } },
      required: ["projectId"],
    }),
    tool("mcp_linear__CreateIssue", "Create an issue in Linear", {
      type: "object",
      properties: { teamId: { type: "string" }, title: { type: "string" } },
    }),
    tool("mcp_linear__UpdateIssue", "Update an issue in Linear"),
    tool("mcp_linear__DeleteProject", "Delete a project in Linear"),
    tool("mcp_linear__ListIssues", "List issues in Linear"),
    tool("mcp_linear__ListTeams", "List teams in Linear"),
    tool("mcp_linear__ListUsers", "List users in Linear"),
    tool("mcp_github__ListRepositories", "List GitHub repositories"),
    tool("mcp_github__CreatePullRequest", "Create a pull request on GitHub"),
    tool("mcp_stash__ListItems", "List saved items in Stash"),
  ];
}

/** Deterministic catalogue covering thousands of integrations. */
function largeCatalogue(integrations: number): ToolDefinition[] {
  const catalog: ToolDefinition[] = [];
  const actions = ["List", "Get", "Create"];
  const nouns = ["Projects", "Issues", "Users", "Files"];
  for (let index = 0; index < integrations; index += 1) {
    const integration = `vendor${index}`;
    for (const action of actions) {
      for (const noun of nouns) {
        catalog.push(
          tool(
            `mcp_${integration}__${action}${noun}`,
            `${action} ${noun.replace(/([a-z])([A-Z])/g, "$1 $2")} in ${integration}`,
          ),
        );
      }
    }
  }
  return catalog;
}

function agent(overrides: Partial<AgentDefinition> = {}): AgentDefinition {
  return {
    id: "discovery-agent",
    instructions: "Test",
    model: { model: "scripted", maxOutputTokens: 1000 },
    context: { contextWindow: 32_000 },
    ...overrides,
  };
}

describe("deterministic tokenization and BM25 ranking", () => {
  it("splits camelCase, PascalCase, acronym runs and snake_case", () => {
    expect(splitIdentifier("mcp_linear__ListProjects")).toEqual(["mcp", "linear", "list", "projects"]);
    expect(splitIdentifier("HTTPResponseParser")).toEqual(["http", "response", "parser"]);
    expect(splitIdentifier("getURLForID")).toEqual(["get", "url", "for", "id"]);
    expect(splitIdentifier("snake_case-name")).toEqual(["snake", "case", "name"]);
  });

  it("ranks an exact tool name first", () => {
    const catalog = linearCatalog();
    const [top] = rankToolCatalog(catalog, "mcp_linear__ListProjects", identity, 3);
    expect(top?.tool.name).toBe("mcp_linear__ListProjects");
    expect(top?.exactName).toBe(true);
    expect(top?.highConfidence).toBe(true);
  });

  it("ranks list-projects first for a natural request and prefers read intent", () => {
    const catalog = linearCatalog();
    const ranked = rankToolCatalog(catalog, "list projects linear workspace", identity, 5);
    expect(ranked[0]?.tool.name).toBe("mcp_linear__ListProjects");
    expect(ranked[0]?.highConfidence).toBe(true);

    const writeRanked = rankToolCatalog(catalog, "create issue linear", identity, 3);
    expect(writeRanked[0]?.tool.name).toBe("mcp_linear__CreateIssue");
    const deleteRanked = rankToolCatalog(catalog, "delete project linear", identity, 3);
    expect(deleteRanked[0]?.tool.name).toBe("mcp_linear__DeleteProject");
  });

  it("breaks ties deterministically and ignores catalogue order", () => {
    const catalog = [
      tool("mcp_alpha__ListReports", "List reports"),
      tool("mcp_beta__ListReports", "List reports"),
      tool("mcp_gamma__ListReports", "List reports"),
    ];
    const first = rankToolCatalog(catalog, "list reports", identity, 5).map((entry) => entry.tool.name);
    const reversed = rankToolCatalog([...catalog].reverse(), "list reports", identity, 5).map(
      (entry) => entry.tool.name,
    );
    expect(first).toEqual(reversed);
    expect(first).toEqual([
      "mcp_alpha__ListReports",
      "mcp_beta__ListReports",
      "mcp_gamma__ListReports",
    ]);
  });

  it("keeps two accounts on the same integration distinct and deterministic", () => {
    const catalog = [
      tool("mcp_linear__ListProjects", "List projects", { type: "object", properties: {} }, {
        connectionId: "acct-a",
      }),
      tool("mcp_linear_2__ListProjects", "List projects", { type: "object", properties: {} }, {
        connectionId: "acct-b",
      }),
    ];
    const ranked = rankToolCatalog(catalog, "list projects", identity, 5);
    expect(ranked.map((entry) => entry.tool.connectionId)).toEqual(["acct-a", "acct-b"]);
  });

  it("never leaks unauthorized hidden tool names or schema details", () => {
    const catalog = [
      tool("mcp_linear__ListProjects", "List projects"),
      tool("mcp_internal__DeleteEverything", "Delete everything", { type: "object", properties: {} }, {
        requiredGrants: ["internal:admin"],
      }),
    ];
    const ranked = rankToolCatalog(catalog, "delete everything internal", identity, 5);
    expect(ranked.map((entry) => entry.tool.name)).not.toContain("mcp_internal__DeleteEverything");
    expect(JSON.stringify(ranked)).not.toContain("DeleteEverything");
  });
});

describe("discovery is separate from activation", () => {
  it("returns compact groups for a provider-only query without loading unrelated schemas", async () => {
    const catalog = linearCatalog();
    let registered: string[] = [];
    const search = createToolSearchTool(catalog);
    const result = (await search.execute(
      { query: "linear" },
      {
        runId: "r",
        turn: 1,
        callId: "c",
        identity,
        signal: new AbortController().signal,
        registerTools: (tools) => {
          registered = tools.map((entry) => entry.name);
          return registered;
        },
      },
    )) as {
      broad: boolean;
      groups: Array<{ integration: string; tools: number; actions: string[] }>;
      active: string[];
      discovered: string[];
      skipped: string[];
    };
    expect(result.broad).toBe(true);
    expect(result.groups[0]).toMatchObject({ integration: "linear" });
    expect(result.groups[0]?.tools).toBeGreaterThan(1);
    expect(result.active).toEqual([]);
    expect(registered).toEqual([]);
    expect(result.discovered).not.toContain("mcp_github__ListRepositories");
    // No schema details in the group payload.
    expect(JSON.stringify(result.groups)).not.toMatch(/type.*object|properties/);
  });

  it("activates the high-confidence exact selection for a specific query", async () => {
    const catalog = linearCatalog();
    let registered: string[] = [];
    const search = createToolSearchTool(catalog);
    const result = (await search.execute(
      { query: "list projects linear workspace" },
      {
        runId: "r",
        turn: 1,
        callId: "c",
        identity,
        signal: new AbortController().signal,
        registerTools: (tools) => {
          registered = tools.map((entry) => entry.name);
          return registered;
        },
      },
    )) as { active: string[]; skipped: string[]; skippedDetails: Array<{ name: string; reason: string }> };
    expect(result.active).toEqual(["mcp_linear__ListProjects"]);
    expect(registered).toEqual(["mcp_linear__ListProjects"]);
    expect(result.skipped.length).toBeGreaterThan(0);
    expect(result.skippedDetails.every((entry) => entry.reason.length > 0)).toBe(true);
  });

  it("supports exact names through the existing search interface", async () => {
    const catalog = linearCatalog();
    let registered: string[] = [];
    const search = createToolSearchTool(catalog);
    const result = (await search.execute(
      { query: "mcp_github__CreatePullRequest" },
      {
        runId: "r",
        turn: 1,
        callId: "c",
        identity,
        signal: new AbortController().signal,
        registerTools: (tools) => {
          registered = tools.map((entry) => entry.name);
          return registered;
        },
      },
    )) as { active: string[] };
    expect(result.active).toEqual(["mcp_github__CreatePullRequest"]);
    expect(registered).toEqual(["mcp_github__CreatePullRequest"]);
  });

  it("distinguishes discovered, active and skipped tools with actionable reasons", async () => {
    const catalog = linearCatalog();
    const search = createToolSearchTool(catalog);
    const result = (await search.execute(
      { query: "linear projects" },
      {
        runId: "r",
        turn: 1,
        callId: "c",
        identity,
        signal: new AbortController().signal,
        registerTools: () => [],
      },
    )) as {
      discovered: string[];
      active: string[];
      loaded: string[];
      skipped: string[];
      skippedDetails: Array<{ name: string; reason: string }>;
      note: string;
    };
    expect(result.discovered.length).toBeGreaterThan(0);
    expect(result.active).toEqual([]);
    expect(result.loaded).toEqual([]);
    expect(result.note).toMatch(/No tool was activated|narrower|exact/);
    expect(result.skippedDetails[0]?.reason).toMatch(/session tool limit|schema budget|not activated/);
  });

  it("keeps summaries and search results bounded even for thousands of integrations", async () => {
    const catalog = largeCatalogue(1_000);
    const search = createToolSearchTool(catalog);
    const started = performance.now();
    const result = (await search.execute(
      { query: "vendor42" },
      {
        runId: "r",
        turn: 1,
        callId: "c",
        identity,
        signal: new AbortController().signal,
        registerTools: () => [],
      },
    )) as { groups: unknown[]; discovered: string[]; skippedDetails: unknown[] };
    expect(result.groups.length).toBeLessThanOrEqual(8);
    expect(result.discovered.length).toBeLessThanOrEqual(8);
    expect(result.skippedDetails.length).toBeLessThanOrEqual(8);
    expect(performance.now() - started).toBeLessThan(5_000);
    const ranked = searchToolCatalog(catalog, "list projects vendor42", identity, 3);
    expect(ranked[0]?.name).toBe("mcp_vendor42__ListProjects");
  });

  it("keeps existing callers compatible with searchToolCatalog", () => {
    const catalog = linearCatalog();
    const matches = searchToolCatalog(catalog, "list projects linear", identity, 5);
    expect(matches.map((entry) => entry.name)).toContain("mcp_linear__ListProjects");
  });
});

describe("end-to-end discovery with the 16k route", () => {
  it("LoadProjects is called once, exactly one schema is active and the current task survives", async () => {
    const catalog = linearCatalog();
    const model = createScriptedModelAdapter([
      { toolCalls: [{ callId: "s1", name: "search_tools", arguments: { query: "linear" } }] },
      { toolCalls: [{ callId: "s2", name: "search_tools", arguments: { query: "list projects linear workspace" } }] },
      { toolCalls: [{ callId: "p1", name: "mcp_linear__ListProjects", arguments: {} }] },
      { content: "You have one project." },
    ]);
    const events: Array<{ type: string }> = [];
    const result = await createAgentRuntime({ model }).run(
      agent({
        toolCatalog: catalog,
        model: { model: "scripted", maxOutputTokens: 1000, maxInputTokens: 16_000, inputAccounting: "nexus-v1" },
      }),
      { prompt: "list projects in the linear workspace" },
      { onEvent: (event) => events.push(event) },
    );
    expect(result.status).toBe("Completed");
    expect(model.calls).toHaveLength(4);
    expect(model.calls[2]?.tools.map((entry) => entry.name).sort()).toEqual([
      "mcp_linear__ListProjects",
      "search_tools",
    ]);
    const firstBudget = events.find((event): event is { type: "context.budget" } & Record<string, unknown> => event.type === "context.budget");
    expect(firstBudget).toBeDefined();
    const budgets = model.calls.map((call) =>
      (events.filter((event) => event.type === "context.budget") as Array<Record<string, unknown>>).find(
        (event) => event.estimatedInputTokens !== undefined,
      ),
    );
    expect(budgets.length).toBeGreaterThan(0);
    // The first search never loads unrelated schemas.
    expect(model.calls[1]?.tools.map((entry) => entry.name).sort()).toEqual(["search_tools"]);
    // No mutation of direct tools.
    expect(model.calls[3]?.messages.some((message) => message.role === "tool" && message.toolName === "mcp_linear__ListProjects")).toBe(true);
  });

  it("repeating broad searches cannot accumulate unrelated schemas", async () => {
    const catalog = linearCatalog();
    const model = createScriptedModelAdapter([
      { toolCalls: [{ callId: "s1", name: "search_tools", arguments: { query: "linear" } }] },
      { toolCalls: [{ callId: "s2", name: "search_tools", arguments: { query: "github" } }] },
      { toolCalls: [{ callId: "s3", name: "search_tools", arguments: { query: "stash" } }] },
      { toolCalls: [{ callId: "s4", name: "search_tools", arguments: { query: "linear" } }] },
      { content: "done" },
    ]);
    const result = await createAgentRuntime({ model }).run(
      agent({
        toolCatalog: catalog,
        model: { model: "scripted", maxOutputTokens: 1000, maxInputTokens: 16_000 },
      }),
      { prompt: "find tools" },
    );
    expect(result.status).toBe("Completed");
    for (const call of model.calls) {
      const names = call.tools.map((entry) => entry.name);
      expect(names).toEqual(["search_tools"]);
    }
  });

  it("does not leak unauthorized hidden tools in tool.catalog.loaded or unknown-tool errors", async () => {
    const catalog = [
      tool("mcp_linear__ListProjects", "List projects in Linear"),
      tool("mcp_secret__DeleteAll", "Delete all data", { type: "object", properties: {} }, {
        requiredGrants: ["secret:admin"],
      }),
    ];
    const model = createScriptedModelAdapter([
      { toolCalls: [{ callId: "x1", name: "mcp_secret__DeleteAll", arguments: {} }] },
      { content: "done" },
    ]);
    const events: Array<{ type: string; tools?: readonly string[] }> = [];
    const result = await createAgentRuntime({ model }).run(
      agent({ toolCatalog: catalog }),
      { prompt: "delete everything" },
      { onEvent: (event) => events.push(event as { type: string; tools?: readonly string[] }) },
    );
    expect(result.status).toBe("Completed");
    const loadedEvent = events.find((event) => event.type === "tool.catalog.loaded");
    expect(loadedEvent?.tools).toEqual(["mcp_linear__ListProjects"]);
    const toolResult = result.state.messages.find((message) => message.role === "tool");
    expect(toolResult?.role === "tool" && JSON.stringify(toolResult.content)).toContain("Unknown tool");
    expect(toolResult?.role === "tool" && JSON.stringify(toolResult.content)).not.toContain("exists but is not loaded");
  });

  it("activates a clear winner even when one query filler word is absent from the description", async () => {
    const catalog = [
      tool("mcp_linear__ListProjects", "List projects in Linear"),
      tool("mcp_linear__ListIssues", "List issues in Linear"),
      tool("mcp_linear__ListTeams", "List teams in Linear"),
      tool("mcp_linear__CreateProject", "Create a project in Linear"),
    ];
    const ranked = rankToolCatalog(catalog, "list projects linear workspace", identity, 5);
    expect(ranked[0]?.tool.name).toBe("mcp_linear__ListProjects");
    expect(ranked[0]?.highConfidence).toBe(true);

    let registered: string[] = [];
    const search = createToolSearchTool(catalog);
    const result = (await search.execute(
      { query: "list projects linear workspace" },
      {
        runId: "r",
        turn: 1,
        callId: "c",
        identity,
        signal: new AbortController().signal,
        registerTools: (tools) => {
          registered = tools.map((entry) => entry.name);
          return registered;
        },
      },
    )) as { active: string[] };
    expect(result.active).toEqual(["mcp_linear__ListProjects"]);
    expect(registered).toEqual(["mcp_linear__ListProjects"]);
  });

  it("rolls back selective activation when requestPlanning is legacy while keeping hard limits", async () => {
    const catalog = linearCatalog();
    const model = createScriptedModelAdapter([
      { toolCalls: [{ callId: "s1", name: "search_tools", arguments: { query: "linear" } }] },
      { content: "done" },
    ]);
    const result = await createAgentRuntime({ model }).run(
      agent({
        toolCatalog: catalog,
        model: { model: "scripted", maxInputTokens: 16_000, maxOutputTokens: 1_000 },
        context: { requestPlanning: "legacy" },
      }),
      { prompt: "explore linear" },
    );
    expect(result.status).toBe("Completed");
    // In legacy mode, broad search activates multiple matching tools within the hard budget.
    const secondCallTools = model.calls[1]?.tools.map((entry) => entry.name) ?? [];
    expect(secondCallTools.length).toBeGreaterThan(2);
    expect(secondCallTools).toContain("mcp_linear__ListProjects");
  });
});
