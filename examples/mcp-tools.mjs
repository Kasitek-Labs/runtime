/**
 * MCP tools example — load tools from a local MCP JSON-RPC transport, run a
 * scripted model that calls one, and show policy grants: one tool is allowed,
 * one is denied before it reaches the server.
 *
 * The transport is a plain fetch function, so this runs fully offline with no
 * MCP server, network, API key, or new dependency.
 *
 * Run after `pnpm build`:
 *   node examples/mcp-tools.mjs
 */
import {
  createAgentRuntime,
  createMcpToolAdapter,
  createScriptedModelAdapter,
} from "../dist/index.js";

const rpcCalls = [];

const fetchImpl = async (_url, init) => {
  const request = JSON.parse(String(init?.body));
  rpcCalls.push(request.method);

  if (request.method === "tools/list") {
    return json({
      jsonrpc: "2.0",
      id: request.id,
      result: {
        tools: [
          {
            name: "search_docs",
            description: "Search the documentation.",
            inputSchema: {
              type: "object",
              required: ["query"],
              properties: { query: { type: "string", minLength: 1 } },
            },
          },
          {
            name: "admin_reset",
            description: "Reset the environment (admin only).",
            inputSchema: { type: "object", properties: {} },
          },
        ],
      },
    });
  }

  if (request.method === "tools/call") {
    const { name, arguments: args } = request.params;
    return json({
      jsonrpc: "2.0",
      id: request.id,
      result: {
        content:
          name === "search_docs"
            ? { matches: ["ADR-0004"], query: args.query }
            : { reset: true },
        isError: false,
      },
    });
  }

  throw new Error(`Unexpected MCP method: ${request.method}`);
};

function json(body) {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

const mcp = createMcpToolAdapter({
  serverUrl: "https://mcp.local/rpc",
  fetchImpl,
  toolPrefix: "mcp_",
  // requiredGrants maps each MCP tool to the grants the caller must hold.
  // The policy engine checks them before execute() runs, so a denied call
  // never reaches the transport.
  requiredGrants: (name) => (name === "admin_reset" ? ["admin:all"] : ["docs:read"]),
});

const tools = await mcp.loadTools();
console.log(
  "loaded tools:",
  tools.map((tool) => `${tool.name} [${tool.requiredGrants.join(", ")}]`).join(", "),
);

const runtime = createAgentRuntime({
  model: createScriptedModelAdapter([
    {
      toolCalls: [
        {
          callId: "call-1",
          name: "mcp_search_docs",
          arguments: { query: "context budget" },
        },
      ],
    },
    {
      toolCalls: [{ callId: "call-2", name: "mcp_admin_reset", arguments: {} }],
    },
    { content: "Found ADR-0004; the admin reset was denied by policy." },
  ]),
  defaultIdentity: { principalId: "demo-user", grants: ["docs:read"] },
});

const agent = {
  id: "mcp-tools-demo",
  instructions: "Use the MCP tools when asked.",
  model: { model: "scripted" },
  tools,
  limits: { maxTurns: 4, maxToolCalls: 4 },
};

const stream = runtime.stream(agent, {
  prompt: "Search the docs, then reset the environment.",
});

for await (const event of stream) {
  if (event.type === "tool.completed") {
    const label = event.isError ? "tool error result" : "tool result";
    console.log(`${label} (${event.toolName}):`, JSON.stringify(event.result));
  } else if (event.type === "tool.denied") {
    console.log(`tool denied (${event.toolName}): ${event.reason}`);
  }
}

const outcome = await stream.result;
console.log("status:", outcome.status);
if (outcome.status === "Completed") {
  console.log("output:", outcome.output);
}
console.log(
  "tools/call requests that reached the mock server:",
  rpcCalls.filter((method) => method === "tools/call").length,
);
