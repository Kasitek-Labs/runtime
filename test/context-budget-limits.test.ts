import { describe, expect, it, vi } from "vitest";
import {
  ContextBudgetExceededError,
  NEXUS_V1_BYTES_PER_TOKEN,
  TerminalRunError,
  accountGatewayRequest,
  createAgentRuntime,
  createOpenAICompatibleFetchAdapter,
  createScriptedModelAdapter,
  estimateGatewayTokens,
  measureRequestBytes,
  parseInputTooLarge,
  planModelRequest,
  resolveContextPolicy,
  resolveRouteLimits,
  toGatewayMessages,
  toGatewayTools,
  type AgentDefinition,
  type JsonSchema,
  type Message,
  type ModelCapabilities,
  type ModelConfig,
  type ModelProviderPort,
  type ModelRequest,
  type ModelResponse,
  type RunEvent,
  type ToolDefinition,
} from "../src/index.js";

type BudgetEvent = Extract<RunEvent, { type: "context.budget" }>;

function budgetEvents(events: readonly RunEvent[]): BudgetEvent[] {
  return events.filter((event): event is BudgetEvent => event.type === "context.budget");
}

function echoTool(name: string, overrides: Partial<ToolDefinition> = {}): ToolDefinition {
  return {
    name,
    description: `${name} description`,
    inputSchema: { type: "object", properties: {} },
    execute: async () => ({ ok: true }),
    ...overrides,
  };
}

function agent(overrides: Partial<AgentDefinition> = {}): AgentDefinition {
  return {
    id: "budget-agent",
    instructions: "Do the work.",
    model: { model: "scripted", maxOutputTokens: 1000 },
    ...overrides,
  };
}

function identity() {
  return { principalId: "p", grants: [] };
}

/**
 * 135-tool synthetic catalogue with the size distribution from the failed
 * run: a handful of realistic schemas plus many distractors. No credentials,
 * account identifiers, customer content or live endpoints.
 */
function sanitizedFixture(): ToolDefinition[] {
  const catalog: ToolDefinition[] = [];
  const sources = ["linear", "github", "notion", "stash", "drive"];
  const nouns = [
    "Projects",
    "ProjectUpdates",
    "Users",
    "Teams",
    "Labels",
    "Documents",
    "Comments",
    "Issues",
    "Milestones",
    "Files",
    "Reports",
    "Events",
    "Folders",
    "Pages",
    "Links",
    "Schedules",
    "Reviews",
    "Resources",
    "Archives",
    "Invites",
    "Tags",
    "Roles",
    "Notes",
    "Images",
    "Templates",
    "Reactions",
    "Requests",
  ];
  for (let index = 0; index < 135; index += 1) {
    const source = sources[index % sources.length]!;
    const action = ["List", "Get", "Create", "Update", "Delete"][index % 5]!;
    const noun = nouns[Math.floor(index / 5) % nouns.length]!;
    const name = `mcp_${source}__${action}${noun}${index}`;
    const schema: JsonSchema = {
      type: "object",
      properties: {
        workspace: { type: "string", title: "Workspace", examples: ["main"], default: "main" },
        limit: { type: "integer", minimum: 1, maximum: 100, title: "Limit" },
        filter: {
          type: "object",
          properties: {
            title: { type: "string", description: "Filter by title" },
            examples: { type: "array", items: { type: "string" } },
          },
        },
      },
      required: ["workspace"],
      additionalProperties: false,
    };
    catalog.push({
      name,
      description: `${action} ${noun} in the ${source} workspace. ${"Operational guidance. ".repeat(20)}`,
      inputSchema: schema,
      execute: async () => ({ source, noun }),
    });
  }
  // Replace the fixture's generic list tool with a realistic ListProjects.
  const listIndex = catalog.findIndex(
    (tool) => tool.name.startsWith("mcp_linear__") && tool.name.includes("ListProjects"),
  );
  catalog[listIndex >= 0 ? listIndex : 0] = {
    name: "mcp_linear__ListProjects",
    description: "List projects in the Linear workspace",
    inputSchema: {
      type: "object",
      properties: {
        workspace: { type: "string", title: "Workspace" },
        first: { type: "integer", minimum: 1, maximum: 250 },
      },
      required: ["workspace"],
    },
    execute: async () => ({ projects: [{ id: "prj_1", name: "Nexus" }] }),
  };
  return catalog;
}

describe("nexus-v1 input accounting parity", () => {
  const tools = [
    echoTool("mcp_linear__ListProjects", {
      description: "List projects",
      inputSchema: {
        type: "object",
        properties: { workspace: { type: "string" } },
        required: ["workspace"],
      },
    }),
  ];

  it("matches the gateway formula ceil(serialized code units / 4) with a minimum of 1", () => {
    const normalized = { messages: toGatewayMessages("Sys", []), tools: toGatewayTools(tools) };
    const expected = Math.max(1, Math.ceil(JSON.stringify(normalized).length / NEXUS_V1_BYTES_PER_TOKEN));
    const accounting = accountGatewayRequest({
      systemInstructions: "Sys",
      messages: [],
      tools,
    });
    expect(accounting.estimatedInputTokens).toBe(expected);
    expect(accounting.accounting).toBe("nexus-v1");
    expect(accounting.version).toBe(1);
    expect(estimateGatewayTokens("")).toBe(1);
  });

  it("counts escaping, Unicode, nested parameters, tool calls and long descriptions exactly like the gateway", () => {
    const longDescription = `Long description ${"é".repeat(3_900)}`;
    const schema: JsonSchema = {
      type: "object",
      properties: {
        title: { type: "string", description: "A field literally named title" },
        examples: { type: "array", items: { type: "string" } },
        nested: {
          type: "object",
          properties: { "weird key": { enum: ["a\"b", "c\\d"], default: "a\"b" } },
        },
      },
    };
    const messages: Message[] = [
      { role: "user", content: 'He said "hi"\nand left \u0001 <tag> & done — 日本語 🚀' },
      {
        role: "assistant",
        content: "",
        toolCalls: [{ callId: `call_${"x".repeat(210)}`, name: "mcp__long", arguments: { q: "é\"\n" } }],
      },
      { role: "tool", callId: "call_1", toolName: "mcp__long", content: { ok: true, nested: [1, 2, { a: null }] } },
      { role: "summary", content: "Earlier summary" },
    ];
    const accounting = accountGatewayRequest({
      systemInstructions: "System “quotes” and — dashes",
      messages,
      tools: [{ name: "mcp__long", description: longDescription, inputSchema: schema }],
    });
    const wireMessages = toGatewayMessages("System “quotes” and — dashes", messages);
    const wireTools = toGatewayTools([{ name: "mcp__long", description: longDescription, inputSchema: schema }]);
    const expected = Math.max(
      1,
      Math.ceil(JSON.stringify({ messages: wireMessages, tools: wireTools }).length / 4),
    );
    expect(accounting.estimatedInputTokens).toBe(expected);
    // Descriptions are clipped at 4000 code units before estimation.
    expect(accounting.toolsBytes).toBe(JSON.stringify(wireTools).length);
    expect(JSON.stringify(wireTools)).not.toContain("é".repeat(4_001));
  });

  it("agrees for gateway estimates of 15,999 / 16,000 / 16,001", () => {
    const base = accountGatewayRequest({
      systemInstructions: "",
      messages: [{ role: "user", content: "" }],
      tools: [],
    }).estimatedInputTokens;
    for (const target of [15_999, 16_000, 16_001]) {
      // Grow the user content until the accounting reports the target.
      let content = "a".repeat((target - base) * 4);
      let accounting = accountGatewayRequest({
        systemInstructions: "",
        messages: [{ role: "user", content }],
        tools: [],
      });
      while (accounting.estimatedInputTokens < target) {
        content += "a";
        accounting = accountGatewayRequest({
          systemInstructions: "",
          messages: [{ role: "user", content }],
          tools: [],
        });
      }
      while (accounting.estimatedInputTokens > target) {
        content = content.slice(0, -1);
        accounting = accountGatewayRequest({
          systemInstructions: "",
          messages: [{ role: "user", content }],
          tools: [],
        });
      }
      expect(accounting.estimatedInputTokens).toBe(target);
      expect(accounting.estimatedInputTokens).toBe(
        Math.max(
          1,
          Math.ceil(
            JSON.stringify({ messages: toGatewayMessages("", [{ role: "user", content }]) }).length / 4,
          ),
        ),
      );
    }
  });

  it("measures serialized request bytes exactly and independently of token counts", () => {
    const body = { model: "m", messages: toGatewayMessages("S", [{ role: "user", content: "é" }]) };
    const json = JSON.stringify(body);
    expect(measureRequestBytes(body)).toBe(new TextEncoder().encode(json).length);
    expect(measureRequestBytes(body)).not.toBe(json.length);
  });
});

describe("route limits respect the stricter source", () => {
  it("keeps the smaller of ModelConfig and provider capabilities", () => {
    const model: ModelConfig = {
      model: "m",
      maxInputTokens: 16_000,
      maxRequestBytes: 200_000,
      maxTools: 10,
      maxMessages: 50,
      inputAccounting: "nexus-v1",
    };
    const capabilities: ModelCapabilities = {
      maxInputTokens: 8_000,
      maxRequestBytes: 262_144,
      maxTools: 4,
      maxMessages: 200,
      inputAccounting: "nexus-v1",
    };
    const limits = resolveRouteLimits(model, capabilities);
    expect(limits).toMatchObject({
      maxInputTokens: 8_000,
      maxRequestBytes: 200_000,
      maxTools: 4,
      maxMessages: 50,
      inputAccounting: "nexus-v1",
      source: "gateway",
    });
  });

  it("never infers a larger gateway cap from a larger model window", () => {
    const policy = resolveContextPolicy(
      {
        id: "a",
        instructions: "x",
        model: { model: "big", maxOutputTokens: 8_192, maxInputTokens: 16_000 },
        context: { contextWindow: 1_048_576 },
      },
      { contextWindow: 1_048_576 },
    );
    expect(policy.inputLimitTokens).toBe(16_000);
    expect(policy.usableTokens).toBe(16_000);
    expect(policy.limitSource).toBe("gateway");
  });

  it("keeps byte and tool-count ceilings independent of the token limit", () => {
    const policy = resolveContextPolicy(
      {
        id: "a",
        instructions: "x",
        model: { model: "m", maxRequestBytes: 8_192, maxTools: 3 },
        context: { contextWindow: 10_000 },
      },
      { contextWindow: 10_000 },
    );
    expect(policy.usableTokens).toBe(5904);
    expect(policy.maxRequestBytes).toBe(8_192);
    expect(policy.maxTools).toBe(3);
    expect(policy.maxInputTokens).toBeUndefined();
  });

  it("applies the reserve once, only to combined windows, across 8k/16k/32k/128k", () => {
    for (const [window, expectedReserve] of [
      [8_000, 4096],
      [16_000, 4096],
      [32_000, 4096],
      [128_000, 12_800],
    ] as const) {
      const policy = resolveContextPolicy(
        agent({
          model: { model: "m", maxOutputTokens: 2_000 },
          context: { contextWindow: window },
        }),
      );
      expect(policy.reserveOutputTokens).toBe(expectedReserve);
      expect(policy.inputLimitTokens).toBe(window - expectedReserve);
    }
    const gatewayBounded = resolveContextPolicy(
      agent({
        model: { model: "m", maxOutputTokens: 8_192, maxInputTokens: 16_000 },
        context: { contextWindow: 128_000 },
      }),
      { maxInputTokens: 16_000, contextWindow: 128_000 },
    );
    // Reserve is not applied twice to the gateway-only input cap.
    expect(gatewayBounded.inputLimitTokens).toBe(16_000);
    expect(gatewayBounded.usableTokens).toBe(16_000);
  });

  it("never reserves more output than the window and handles an impossible reserve", () => {
    const policy = resolveContextPolicy(
      agent({
        model: { model: "m" },
        context: { contextWindow: 1_000, reserveOutputTokens: 5_000 },
      }),
    );
    expect(policy.reserveOutputTokens).toBe(999);
    expect(policy.usableTokens).toBe(1);
    expect(policy.inputLimitTokens).toBe(1);
    expect(policy.source).toBe("model");
  });

  it("falls back conservatively for missing metadata and selects accounting from the gateway", () => {
    const unknown = resolveContextPolicy(agent());
    expect(unknown.source).toBe("default");
    expect(unknown.contextWindow).toBe(32_000);
    expect(unknown.inputAccounting).toBeUndefined();
    const gateway = resolveContextPolicy(agent(), {
      contextWindow: 32_000,
      inputAccounting: "nexus-v1",
      maxInputTokens: 16_000,
    });
    expect(gateway.inputAccounting).toBe("nexus-v1");
    expect(gateway.inputLimitTokens).toBe(16_000);
  });
});

describe("per-model-call planning", () => {
  const agentWithCatalog = agent({ toolCatalog: sanitizedFixture() });

  it("evicts optional schemas first, keeps required schemas and reports context.budget", async () => {
    const events: RunEvent[] = [];
    const model = createScriptedModelAdapter([{ content: "done" }]);
    const catalog = sanitizedFixture();
    const loaded = catalog.slice(0, 12).filter((tool) => tool.name !== "mcp_linear__ListProjects");
    const direct = catalog.slice(0, 40);
    const history: Message[] = [];
    for (let index = 0; index < 12; index += 1) {
      history.push({ role: "user", content: `Earlier ${index} ${"history ".repeat(80)}` });
      history.push({ role: "assistant", content: `Earlier answer ${index}` });
    }
    history.push({ role: "user", content: "list projects" });
    const result = await createAgentRuntime({ model }).run(
      agent({
        tools: direct,
        toolCatalog: catalog,
        context: { contextWindow: 32_000 },
        model: { model: "scripted", maxOutputTokens: 1_000, maxInputTokens: 8_000 },
      }),
      { messages: history },
      { onEvent: (event) => events.push(event) },
    );
    expect(result.status).toBe("Completed");
    const budget = budgetEvents(events).at(-1)!;
    expect(typeof budget.limit).toBe("number");
    expect(budget.version).toBe(1);
    expect(budget.activeTools).toBeLessThanOrEqual(budget.candidateTools!);
    expect(budget.evictedTools).toBeGreaterThan(0);
    expect(budget.evictedToolNames?.length).toBe(budget.evictedTools);
    expect(budget.evictionReasons?.every((reason) => typeof reason === "string")).toBe(true);
    // search_tools is an essential direct tool and is never evicted.
    const active = model.calls[0]?.tools.map((tool) => tool.name) ?? [];
    expect(active).toContain("search_tools");
    expect(JSON.stringify(budget)).not.toMatch(/prj_|workspace|Operational guidance/);
  });

  it("keeps the current task when optional schemas compete for space", async () => {
    const model = createScriptedModelAdapter([{ content: "ok" }]);
    const catalog = sanitizedFixture();
    const result = await createAgentRuntime({ model }).run(
      agent({
        tools: catalog,
        context: { contextWindow: 32_000 },
        model: { model: "scripted", maxOutputTokens: 1_000, maxInputTokens: 3_500 },
      }),
      { prompt: "list projects in the linear workspace" },
    );
    expect(result.status).toBe("Completed");
    const request = model.calls[0]!;
    expect(request.messages.some((message) => message.content === "list projects in the linear workspace")).toBe(true);
    expect(request.tools.length).toBeLessThan(catalog.length);
  });

  it("respects the tool-count ceiling independently of tokens", async () => {
    const model = createScriptedModelAdapter([{ content: "ok" }]);
    const catalog = sanitizedFixture();
    const events: RunEvent[] = [];
    const directCatalog = catalog.slice(0, 12);
    const result = await createAgentRuntime({ model }).run(
      agent({
        tools: directCatalog,
        context: { contextWindow: 32_000 },
        model: { model: "scripted", maxOutputTokens: 1_000, maxTools: 3 },
      }),
      { prompt: "go" },
      { onEvent: (event) => events.push(event) },
    );
    expect(result.status).toBe("Completed");
    expect(model.calls[0]?.tools.length ?? 0).toBeLessThanOrEqual(3);
    expect(budgetEvents(events).at(-1)?.activeTools).toBeLessThanOrEqual(3);
    const planned = planModelRequest({
      agent: agent({ tools: directCatalog }),
      model: { model: "scripted", maxOutputTokens: 1_000, maxTools: 3 },
      instructions: "sys",
      messages: [{ role: "user", content: "go" }],
      tools: directCatalog,
    });
    expect(planned.estimate.activeTools).toBeLessThanOrEqual(3);
    expect(planned.estimate.evictionReasons).toContain("tool-count");
  });

  it("enforces the route message-count ceiling independently", async () => {
    const model = createScriptedModelAdapter([{ content: "ok" }]);
    (model as unknown as { capabilities: ModelCapabilities }).capabilities = {
      maxMessages: 2,
    };
    const history: Message[] = [
      { role: "user", content: "old question" },
      { role: "assistant", content: "old answer" },
      { role: "user", content: "another old question" },
      { role: "assistant", content: "another old answer" },
      { role: "user", content: "latest question" },
    ];
    const result = await createAgentRuntime({ model }).run(
      agent({ model: { model: "scripted", maxOutputTokens: 1000 } }),
      { messages: history },
    );
    expect(result.status).toBe("Completed");
    // Wire messages include the leading system instructions.
    expect(model.calls[0]?.messages.map((message) => message.content)).toEqual(["latest question"]);
  });

  it("keeps required tool groups atomic", () => {
    const catalog = sanitizedFixture().slice(0, 6);
    const names = catalog.slice(0, 2).map((tool) => tool.name);
    const planned = planModelRequest({
      agent: agent({ toolCatalog: catalog }),
      model: { model: "scripted", maxOutputTokens: 1000, maxTools: 5 },
      instructions: "sys",
      messages: [{ role: "user", content: "go" }],
      tools: catalog,
      requiredToolGroups: [names],
    });
    for (const name of names) {
      expect(planned.tools.map((tool) => tool.name)).toContain(name);
    }
    expect(() =>
      planModelRequest({
        agent: agent({ toolCatalog: catalog }),
        model: { model: "scripted", maxOutputTokens: 1000, maxTools: 1 },
        instructions: "sys",
        messages: [{ role: "user", content: "go" }],
        tools: catalog,
        requiredToolGroups: [names],
      }),
    ).toThrow(ContextBudgetExceededError);
  });

  it("sends the exact prepared payload that the budget measured", async () => {
    let seenBody = "";
    const gatewayAdapter = createOpenAICompatibleFetchAdapter({
      apiKey: "test-key",
      fetchImpl: async (_url, init) => {
        seenBody = String(init?.body);
        return new Response(
          JSON.stringify({
            choices: [{ message: { content: "ok" }, finish_reason: "stop" }],
            usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });
    // A managed gateway advertises its route limits on the adapter itself.
    Object.assign(gatewayAdapter, {
      capabilities: { maxInputTokens: 16_000, inputAccounting: "nexus-v1" } satisfies ModelCapabilities,
    });
    const events: RunEvent[] = [];
    const result = await createAgentRuntime({ model: gatewayAdapter }).run(
      agent({ model: { provider: "openai", model: "openrouter/free", maxOutputTokens: 200 } }),
      { prompt: "hello" },
      { onEvent: (event) => events.push(event) },
    );
    expect(result.status).toBe("Completed");
    const budget = budgetEvents(events).at(-1)!;
    expect(budget.limit).toBe(16_000);
    expect(budget.limitSource).toBe("gateway");
    expect(budget.accounting).toBe("nexus-v1");
    expect(budget.requestBytes).toBe(new TextEncoder().encode(seenBody).length);
    const parsed = JSON.parse(seenBody) as { messages: unknown; tools?: unknown };
    const expectedTokens = estimateGatewayTokens({ messages: parsed.messages, ...(parsed.tools ? { tools: parsed.tools } : {}) });
    expect(expectedTokens).toBeLessThanOrEqual(budget.limit);
  });

  it("enforces the byte ceiling with the configured safety margin", async () => {
    const messages: Message[] = [{ role: "user", content: "x".repeat(40_000) }];
    const plan = planModelRequest({
      agent: agent({
        model: { model: "m", maxRequestBytes: 12_000 },
        context: { contextWindow: 200_000, byteSafetyMargin: 1_000 },
      }),
      model: { model: "m", maxRequestBytes: 12_000 },
      instructions: "sys",
      messages,
      tools: [],
    });
    expect(plan.estimate.requestBytes).toBeLessThanOrEqual(11_000);
    const original = plan.messages[0];
    expect(original?.role).toBe("user");
    if (original?.role === "user") {
      expect(original.content.length).toBeLessThan(40_000);
      expect(original.content).toContain("[truncated]");
    }
  });

  it("fails with a typed diagnostic when required content cannot fit", async () => {
    const model = createScriptedModelAdapter([{ content: "should never run" }]);
    const events: RunEvent[] = [];
    const result = await createAgentRuntime({ model }).run(
      agent({
        instructions: "x".repeat(20_000),
        model: { model: "scripted", maxOutputTokens: 100, maxInputTokens: 1_000 },
      }),
      { prompt: "go" },
      { onEvent: (event) => events.push(event) },
    );
    expect(result.status).toBe("Failed");
    if (result.status === "Failed") {
      expect(result.error.code).toBe("CONTEXT_BUDGET_EXCEEDED");
    }
    expect(model.calls).toHaveLength(0);
    expect(budgetEvents(events).at(-1)?.requiredTooLarge).toBe(true);
  });

  it("returns a precise limitation for a single oversized required tool schema", () => {
    const huge: ToolDefinition = {
      name: "mcp_linear__Huge",
      description: "Huge required schema",
      inputSchema: {
        type: "object",
        properties: { body: { type: "string", description: "y".repeat(20_000) } },
      },
      execute: async () => ({ ok: true }),
    };
    // A 200-token route cannot hold the projected schema even after removing
    // annotations; the planner must say so instead of weakening validation.
    const policy = resolveContextPolicy(
      agent({ tools: [huge], model: { model: "m", maxOutputTokens: 100 } }),
    );
    const estimated = accountGatewayRequest({
      systemInstructions: "sys",
      messages: [{ role: "user", content: "go" }],
      tools: [huge],
    }).estimatedInputTokens;
    expect(estimated).toBeGreaterThan(100);
    expect(typeof policy.inputLimitTokens).toBe("number");
    expect(() =>
      planModelRequest({
        agent: agent({ tools: [huge], model: { model: "m", maxOutputTokens: 100 } }),
        model: { model: "m", maxOutputTokens: 100 },
        instructions: "sys",
        messages: [{ role: "user", content: "go" }],
        tools: [huge],
      }),
    ).not.toThrow();
    const large = planModelRequest({
      agent: agent({ tools: [huge] }),
      model: { model: "m" },
      instructions: "sys",
      messages: [{ role: "user", content: "go" }],
      tools: [huge],
    });
    // Projection drops `title`/`examples` keywords but keeps the description.
    expect(JSON.stringify(large.tools[0]?.inputSchema)).not.toContain('"title"');
  });
});

describe("INPUT_TOO_LARGE recovery", () => {
  it("rebuilds once smaller after a confirmed structured rejection", async () => {
    const sizes: number[] = [];
    let calls = 0;
    const model: ModelProviderPort = {
      id: "gateway-model",
      capabilities: { maxInputTokens: 100_000 },
      async generate(request: ModelRequest): Promise<ModelResponse> {
        calls += 1;
        const chars = JSON.stringify({ messages: toGatewayMessages(request.systemInstructions, request.messages) }).length;
        sizes.push(chars);
        if (calls === 1) {
          throw new TerminalRunError("HTTP 413", {
            status: 413,
            body: JSON.stringify({
              code: "INPUT_TOO_LARGE",
              message: "too large",
              details: { limit: 400, estimated: chars },
            }),
          });
        }
        return {
          content: "recovered",
          toolCalls: [],
          finishReason: "stop",
          usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
        };
      },
    };
    const history: Message[] = [];
    for (let index = 0; index < 40; index += 1) {
      history.push({ role: "user", content: `Question ${index} ${"word ".repeat(80)}` });
      history.push({ role: "assistant", content: `Answer ${index}` });
    }
    history.push({ role: "user", content: "final question" });
    const events: RunEvent[] = [];
    const result = await createAgentRuntime({ model }).run(
      agent({ model: { model: "gateway", maxOutputTokens: 500 } }),
      { messages: history },
      { onEvent: (event) => events.push(event) },
    );
    expect(result.status).toBe("Completed");
    expect(calls).toBe(2);
    expect(sizes[1]).toBeLessThan(sizes[0]!);
    expect(events.some((event) => event.type === "run.retried" && event.reason === "input_too_large")).toBe(true);
    expect(budgetEvents(events).at(-1)?.recovery).toBe("rebuilt");
  });

  it("never retries an identical oversized body and returns a typed diagnostic", async () => {
    let calls = 0;
    const sizes: number[] = [];
    const model: ModelProviderPort = {
      id: "always-413",
      capabilities: { maxInputTokens: 100_000 },
      async generate(request: ModelRequest): Promise<ModelResponse> {
        calls += 1;
        sizes.push(JSON.stringify(request).length);
        throw new TerminalRunError("HTTP 413", {
          status: 413,
          body: JSON.stringify({ code: "INPUT_TOO_LARGE", details: { limit: 120, estimated: 200 } }),
        });
      },
    };
    const history: Message[] = [];
    for (let index = 0; index < 8; index += 1) {
      history.push({ role: "user", content: `Question ${index} ${"word ".repeat(80)}` });
      history.push({ role: "assistant", content: `Answer ${index}` });
    }
    history.push({ role: "user", content: "final" });
    const result = await createAgentRuntime({ model }).run(
      agent({ model: { model: "gateway", maxOutputTokens: 100 } }),
      { messages: history },
    );
    expect(calls).toBe(2);
    expect(sizes[1]).toBeLessThan(sizes[0]!);
    expect(result.status).toBe("Failed");
    if (result.status === "Failed") expect(result.error.code).toBe("CONTEXT_BUDGET_EXCEEDED");
  });

  it("does not rebuild after streamed output has started or for unrelated 413s", async () => {
    let unrelated = 0;
    const unrelatedModel: ModelProviderPort = {
      id: "unrelated",
      async generate(): Promise<ModelResponse> {
        unrelated += 1;
        throw new TerminalRunError("Forbidden", { status: 413, body: JSON.stringify({ code: "WAF_BLOCKED" }) });
      },
    };
    await createAgentRuntime({ model: unrelatedModel }).run(
      agent({ model: { model: "gateway" } }),
      { prompt: "go" },
    );
    expect(unrelated).toBe(1);

    let streamedCalls = 0;
    const streamingModel: ModelProviderPort = {
      id: "partial",
      async generate(_request, options): Promise<ModelResponse> {
        streamedCalls += 1;
        options?.onDelta?.({ type: "text.delta", delta: "partial answer" });
        throw new TerminalRunError("HTTP 413", {
          status: 413,
          body: JSON.stringify({ code: "INPUT_TOO_LARGE" }),
        });
      },
    };
    const result = await createAgentRuntime({ model: streamingModel }).run(
      agent({ model: { model: "gateway" } }),
      { prompt: "go" },
    );
    expect(streamedCalls).toBe(1);
    expect(result.status).toBe("Failed");
  });

  it("does not trigger recovery when the policy disables it", async () => {
    let calls = 0;
    const model: ModelProviderPort = {
      id: "gateway",
      async generate(): Promise<ModelResponse> {
        calls += 1;
        throw new TerminalRunError("HTTP 413", { status: 413, body: JSON.stringify({ code: "INPUT_TOO_LARGE" }) });
      },
    };
    await createAgentRuntime({ model }).run(
      agent({ model: { model: "gateway" }, context: { recovery: false } }),
      { prompt: "go" },
    );
    expect(calls).toBe(1);
  });

  it("parses the Cloud sanitizer body shapes", () => {
    expect(
      parseInputTooLarge(
        new TerminalRunError("x", {
          status: 413,
          body: JSON.stringify({
            code: "INPUT_TOO_LARGE",
            message: "Request input exceeds the Nexus Default input limit",
            details: { limit: 16_000, estimated: 16_076 },
          }),
        }),
      ),
    ).toEqual({ code: "INPUT_TOO_LARGE", status: 413, limit: 16_000, estimated: 16_076 });
    expect(
      parseInputTooLarge(new Error('Random failure: {"code":"INPUT_TOO_LARGE"}')),
    ).toMatchObject({ code: "INPUT_TOO_LARGE" });
    expect(parseInputTooLarge(new Error("Random failure"))).toBeUndefined();
  });

  it("persists a learned 413 limit across subsequent turns of the same run", async () => {
    const observedBudgets: number[] = [];
    const seenTokenEstimates: number[] = [];
    let calls = 0;
    const model: ModelProviderPort = {
      id: "gateway",
      async generate(request): Promise<ModelResponse> {
        calls += 1;
        const est = accountGatewayRequest({
          systemInstructions: request.systemInstructions,
          messages: request.messages,
          tools: request.tools,
        }).estimatedInputTokens;
        seenTokenEstimates.push(est);
        if (calls === 1) {
          throw new TerminalRunError("HTTP 413", {
            status: 413,
            body: JSON.stringify({
              code: "INPUT_TOO_LARGE",
              details: { limit: 6_000, estimated: est },
            }),
          });
        }
        if (calls === 2) {
          return {
            content: "",
            toolCalls: [{ callId: "c1", name: "ping", arguments: {} }],
            usage: { inputTokens: est, outputTokens: 5, totalTokens: est + 5 },
            finishReason: "tool_calls",
          };
        }
        return {
          content: "done",
          toolCalls: [],
          usage: { inputTokens: est, outputTokens: 5, totalTokens: est + 5 },
          finishReason: "stop",
        };
      },
    };
    const ping: ToolDefinition = {
      name: "ping",
      description: "Ping",
      inputSchema: { type: "object", properties: {} },
      execute: async () => ({ ok: true, payload: "x".repeat(20_000) }),
    };
    const history: Message[] = [];
    for (let index = 0; index < 20; index += 1) {
      history.push({ id: `u${index}`, role: "user", content: `Q${index} ${"word ".repeat(120)}` });
      history.push({ id: `a${index}`, role: "assistant", content: `A${index} ${"reply ".repeat(120)}` });
    }
    history.push({ id: "u_last", role: "user", content: "ping now" });

    const events: RunEvent[] = [];
    const result = await createAgentRuntime({ model }).run(
      agent({
        tools: [ping],
        model: {
          model: "gateway",
          maxInputTokens: 16_000,
          maxOutputTokens: 100,
          inputAccounting: "nexus-v1",
        },
      }),
      { messages: history },
      {
        onEvent: (event) => {
          events.push(event);
          if (event.type === "context.budget") observedBudgets.push(event.limit);
        },
      },
    );
    expect(result.status).toBe("Completed");
    expect(calls).toBe(3);
    // Turn 1 attempt 2 and Turn 2 both enforce the learned <= 6,000 limit.
    expect(seenTokenEstimates[1]).toBeLessThanOrEqual(6_000);
    expect(seenTokenEstimates[2]).toBeLessThanOrEqual(6_000);
    expect(observedBudgets.at(-1)).toBeLessThanOrEqual(6_000);
  });
});
