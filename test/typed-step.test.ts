import { describe, expect, it } from "vitest";
import {
  createLocalExecutionAdapter,
  createScriptedModelAdapter,
  runTypedAgentStep,
  type AgentDefinition,
  type JsonSchema,
  type RunIdentity,
  type ToolDefinition,
} from "../src/index.js";

const extractionSchema: JsonSchema = {
  type: "object",
  required: ["date", "zone", "region"],
  additionalProperties: false,
  properties: {
    date: { type: "string" },
    zone: { type: "string" },
    region: { type: "string" },
  },
};

const identity: RunIdentity = {
  tenantId: "tenant-a",
  principalId: "planner-1",
  grants: ["jobs:read", "jobs:write"],
};

function extractionAgent(overrides: Partial<AgentDefinition> = {}): AgentDefinition {
  return {
    id: "dispatcher",
    instructions: "Extract the service date, zone and region as JSON.",
    model: { model: "scripted" },
    ...overrides,
  };
}

describe("AGT-33 bounded typed agent steps and delegated authority", () => {
  it("returns validated typed extraction data for a valid model response", async () => {
    const model = createScriptedModelAdapter([
      {
        content: JSON.stringify({ date: "2026-01-05", zone: "A", region: "EU" }),
        usage: { inputTokens: 30, outputTokens: 12, totalTokens: 42 },
      },
    ]);
    const result = await runTypedAgentStep({
      stepId: "interpret",
      agent: extractionAgent(),
      input: { prompt: "Customer is in zone A, region EU, wants 2026-01-05." },
      identity,
      outputSchema: extractionSchema,
      model,
      executionAdapter: createLocalExecutionAdapter(),
      limits: { maxTurns: 3, maxToolCalls: 2 },
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data).toEqual({ date: "2026-01-05", zone: "A", region: "EU" });
    expect(result.counters).toMatchObject({ turns: 1, toolCalls: 0, totalTokens: 42 });
    expect(result.handoffs).toEqual([]);
    expect(model.calls).toHaveLength(1);
  });

  it("stops invalid output after the configured turn budget and records counters", async () => {
    const invalidTurns = Array.from({ length: 8 }, () => ({
      content: "not json at all",
      usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
    }));
    const model = createScriptedModelAdapter(invalidTurns);
    const result = await runTypedAgentStep({
      stepId: "interpret",
      agent: extractionAgent({ outputRetries: 10 }),
      input: { prompt: "Extract fields." },
      identity,
      outputSchema: extractionSchema,
      model,
      executionAdapter: createLocalExecutionAdapter(),
      limits: { maxTurns: 2 },
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(["BUDGET_EXCEEDED", "INVALID_TYPED_OUTPUT"]).toContain(result.code);
    expect(result.counters.turns).toBeLessThanOrEqual(2);
    expect(model.calls.length).toBeLessThanOrEqual(2);
    expect(result.counters.turns).toBe(model.calls.length);
  });

  it("rejects a fabricated completion payload that is outside the typed schema", async () => {
    const model = createScriptedModelAdapter([
      {
        content: JSON.stringify({
          date: "2026-01-05",
          zone: "A",
          region: "EU",
          jobId: "job-1",
          jobCreated: true,
        }),
      },
    ]);
    let created = 0;
    const createJob: ToolDefinition = {
      name: "create_job",
      description: "Create a field job",
      risk: "write",
      requiredGrants: ["jobs:write"],
      inputSchema: { type: "object", properties: { slot: { type: "string" } } },
      execute: async () => {
        created += 1;
        return { jobId: "job-1" };
      },
    };
    const result = await runTypedAgentStep({
      stepId: "interpret",
      agent: extractionAgent({ tools: [createJob], unauthorizedToolMode: "fail-run", outputRetries: 0 }),
      input: { prompt: "Extract fields; do not claim the job was booked." },
      identity,
      outputSchema: extractionSchema,
      model,
      executionAdapter: createLocalExecutionAdapter(),
      limits: { maxTurns: 1 },
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("INVALID_TYPED_OUTPUT");
    expect(result.counters.toolCalls).toBe(0);
    expect(created).toBe(0);
    expect(model.calls[0]?.messages.length).toBeGreaterThan(0);
  });

  it("cannot skip an approval-gated write by returning a job id instead", async () => {
    const model = createScriptedModelAdapter([
      {
        toolCalls: [
          { callId: "call-job", name: "create_job", arguments: { slot: "2026-01-05T10:00" } },
        ],
      },
      { content: JSON.stringify({ date: "2026-01-05", zone: "A", region: "EU" }) },
    ]);
    let created = 0;
    const createJob: ToolDefinition = {
      name: "create_job",
      description: "Create a field job",
      risk: "write",
      requiredGrants: ["jobs:write"],
      requiresApproval: true,
      inputSchema: { type: "object", properties: { slot: { type: "string" } } },
      execute: async () => {
        created += 1;
        return { jobId: "job-1" };
      },
    };
    const result = await runTypedAgentStep({
      stepId: "interpret",
      agent: extractionAgent({ tools: [createJob] }),
      input: { prompt: "Extract fields." },
      identity,
      outputSchema: extractionSchema,
      model,
      executionAdapter: createLocalExecutionAdapter(),
      limits: { maxTurns: 3 },
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("APPROVAL_REQUIRED");
    expect(created).toBe(0);
    expect(model.calls).toHaveLength(1);
    expect(result.counters.toolCalls).toBe(0);
  });

  it("bounds recursive handoffs and records the handoff path, turn and tool counts", async () => {
    const model = createScriptedModelAdapter([
      {
        toolCalls: [
          { callId: "c1", name: "transfer_to_agent_b", arguments: { reason: "need b" } },
        ],
      },
      {
        toolCalls: [
          { callId: "c2", name: "transfer_to_agent_a", arguments: { reason: "back to a" } },
        ],
      },
      {
        toolCalls: [
          { callId: "c3", name: "transfer_to_agent_b", arguments: { reason: "loop forever" } },
        ],
      },
    ]);
    const agentA = extractionAgent({
      id: "agent-a",
      handoffs: [{ agentId: "agent-b", description: "Hand off to B" }],
    });
    const agentB = extractionAgent({
      id: "agent-b",
      handoffs: [{ agentId: "agent-a", description: "Hand back to A" }],
    });
    const result = await runTypedAgentStep({
      stepId: "interpret",
      agent: agentA,
      input: { prompt: "Route between agents." },
      identity,
      outputSchema: extractionSchema,
      model,
      executionAdapter: createLocalExecutionAdapter(),
      handoffs: { "agent-a": agentA, "agent-b": agentB },
      maxHandoffs: 1,
      limits: { maxTurns: 6 },
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("HANDOFF_LIMIT_EXCEEDED");
    expect(result.handoffs).toEqual([{ from: "agent-a", to: "agent-b", reason: "need b" }]);
    expect(model.calls).toHaveLength(2);
    expect(result.counters.turns).toBe(2);
  });

  it("preserves narrowed grants, context input and remaining limits across handoffs", async () => {
    let jobWrites = 0;
    const createJob: ToolDefinition = {
      name: "create_job",
      description: "Create a field job",
      risk: "write",
      requiredGrants: ["jobs:write"],
      inputSchema: { type: "object", properties: { slot: { type: "string" } } },
      execute: async () => {
        jobWrites += 1;
        return { jobId: "job-unexpected" };
      },
    };
    const model = createScriptedModelAdapter([
      {
        toolCalls: [
          { callId: "c1", name: "transfer_to_extractor", arguments: { reason: "extract" } },
        ],
      },
      {
        toolCalls: [
          { callId: "c2", name: "create_job", arguments: { slot: "2026-01-05T10:00" } },
        ],
      },
      {
        content: JSON.stringify({ date: "2026-01-05", zone: "A", region: "EU" }),
      },
    ]);
    const extractor = extractionAgent({
      id: "extractor",
      tools: [createJob],
    });
    const parent = extractionAgent({
      id: "dispatcher",
      handoffs: [
        {
          agentId: "extractor",
          description: "Extract fields",
          context: { mode: "lastN", turns: 1 },
        },
      ],
    });
    const result = await runTypedAgentStep({
      stepId: "interpret",
      agent: parent,
      input: { prompt: "Extract fields for case-1." },
      identity: { ...identity, grants: ["jobs:read", "jobs:write"] },
      outputSchema: extractionSchema,
      model,
      executionAdapter: createLocalExecutionAdapter(),
      handoffs: { extractor },
      handoffGrants: { extractor: ["jobs:read"] },
      limits: { maxTurns: 4, maxToolCalls: 2 },
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(jobWrites).toBe(0);
    expect(result.data).toEqual({ date: "2026-01-05", zone: "A", region: "EU" });
    expect(result.handoffs).toEqual([{ from: "dispatcher", to: "extractor", reason: "extract" }]);
    expect(result.counters.turns).toBe(3);
    // The handoff target received the narrowed identity and its own agent instructions.
    expect(model.calls).toHaveLength(3);
    expect(model.calls[1]?.systemInstructions).toContain("Extract the service date");
    // The target did not inherit parent-only turns: remaining budget is enforced mid-handoff.
    const toolResultMessage = model.calls[2]?.messages.find((m) => m.role === "tool");
    expect(toolResultMessage?.role).toBe("tool");
    if (toolResultMessage?.role === "tool") {
      const content = JSON.stringify(toolResultMessage.content);
      expect(content).toContain("Unauthorized");
    }
    expect(result.counters.toolCalls).toBe(0);
  });

  it("blocks a handoff that tries to escalate grants and enforces shared turn budgets across agents", async () => {
    const model = createScriptedModelAdapter([
      { toolCalls: [{ callId: "c1", name: "transfer_to_extractor", arguments: { reason: "go" } }] },
      { toolCalls: [{ callId: "c2", name: "ping", arguments: {} }] },
      { content: JSON.stringify({ date: "2026-01-05", zone: "A", region: "EU" }) },
    ]);
    const ping: ToolDefinition = {
      name: "ping",
      description: "Ping fixture",
      inputSchema: { type: "object", properties: {} },
      execute: async () => ({ ok: true }),
    };
    const extractor = extractionAgent({ id: "extractor", tools: [ping] });
    const parent = extractionAgent({
      id: "dispatcher",
      handoffs: [{ agentId: "extractor", description: "Extract fields" }],
    });

    const escalationModel = createScriptedModelAdapter([
      { toolCalls: [{ callId: "c1", name: "transfer_to_extractor", arguments: { reason: "go" } }] },
    ]);
    const escalation = await runTypedAgentStep({
      stepId: "interpret",
      agent: parent,
      input: { prompt: "Extract." },
      identity: { ...identity, grants: ["jobs:read"] },
      outputSchema: extractionSchema,
      model: escalationModel,
      executionAdapter: createLocalExecutionAdapter(),
      handoffs: { extractor },
      handoffGrants: { extractor: ["jobs:read", "jobs:write"] },
      limits: { maxTurns: 3 },
    });
    expect(escalation.ok).toBe(false);
    if (!escalation.ok) {
      expect(escalation.code).toBe("GRANT_ESCALATION_BLOCKED");
      expect(escalation.handoffs).toEqual([]);
      expect(escalationModel.calls).toHaveLength(1);
    }

    const bounded = await runTypedAgentStep({
      stepId: "interpret",
      agent: parent,
      input: { prompt: "Extract." },
      identity,
      outputSchema: extractionSchema,
      model,
      executionAdapter: createLocalExecutionAdapter(),
      handoffs: { extractor },
      limits: { maxTurns: 2, maxToolCalls: 1 },
    });
    expect(bounded.ok).toBe(false);
    if (bounded.ok) return;
    expect(["BUDGET_EXCEEDED", "INVALID_TYPED_OUTPUT"]).toContain(bounded.code);
    expect(bounded.counters.turns).toBeLessThanOrEqual(2);
    expect(model.calls.length).toBeLessThanOrEqual(2);
    expect(bounded.handoffs).toEqual([{ from: "dispatcher", to: "extractor", reason: "go" }]);
  });
});
