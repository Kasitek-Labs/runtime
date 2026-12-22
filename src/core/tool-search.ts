import type {
  JsonObject,
  JsonValue,
  ToolDefinition,
  ToolExecutionContext,
} from "../contracts/index.js";
import { authorizeTool } from "../policy/policy-engine.js";

export interface ToolSearchOptions {
  name?: string;
  defaultLimit?: number;
  maxLimit?: number;
  maxLoadedTools?: number;
  /** Roll back selective activation independently of hard request limits. */
  selectionMode?: "selective" | "legacy";
}

const DEFAULT_LIMIT = 8;
const MAX_LIMIT = 10;

type SearchIntent = "read" | "write" | "delete" | "cleanup" | "unknown";

const READ_ACTIONS = new Set([
  "list",
  "search",
  "get",
  "read",
  "find",
  "browse",
  "count",
  "inspect",
  "show",
]);
const WRITE_ACTIONS = new Set([
  "create",
  "add",
  "save",
  "update",
  "edit",
  "move",
  "rename",
  "set",
  "complete",
  "reopen",
  "schedule",
  "ensure",
  "promote",
  "append",
  "restore",
  "bulk",
]);
const DELETE_ACTIONS = new Set([
  "delete",
  "remove",
  "trash",
  "archive",
  "purge",
  "cancel",
  "stop",
]);

const STOP_WORDS = new Set([
  "a",
  "an",
  "and",
  "by",
  "for",
  "from",
  "in",
  "is",
  "of",
  "on",
  "or",
  "the",
  "to",
  "with",
]);

/**
 * Split camelCase, PascalCase, acronym runs and snake_case/kebab-case into
 * lowercase tokens. Deterministic and locale-independent.
 */
export function splitIdentifier(value: string): string[] {
  return value
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .replace(/[^A-Za-z0-9]+/g, " ")
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
}

function normalize(value: string): string {
  return splitIdentifier(value).join(" ");
}

function tokens(value: string): string[] {
  return normalize(value).split(/\s+/).filter(Boolean);
}

function queryTokens(value: string): string[] {
  const all = tokens(value);
  const filtered = all.filter((token) => !STOP_WORDS.has(token));
  return filtered.length > 0 ? filtered : all;
}

function classifyIntent(query: string): SearchIntent {
  const normalized = normalize(query);
  if (/\b(clean ?up|cleanup|organize|tidy|audit|review)\b/.test(normalized)) {
    return "cleanup";
  }
  if (/\b(delete|remove|trash|archive|purge)\b/.test(normalized)) {
    return "delete";
  }
  if (/\b(create|add|save|update|edit|move|rename|set|schedule|complete|reopen)\b/.test(normalized)) {
    return "write";
  }
  if (/\b(list|show|find|search|get|read|count|how many|browse|inspect)\b/.test(normalized)) {
    return "read";
  }
  return "unknown";
}

function toolActionName(toolName: string): string | undefined {
  const afterPrefix = toolName.includes("__")
    ? toolName.split("__").slice(1).join("__")
    : toolName;
  const words = splitIdentifier(afterPrefix);
  for (const word of words) {
    if (READ_ACTIONS.has(word) || WRITE_ACTIONS.has(word) || DELETE_ACTIONS.has(word)) {
      return word;
    }
  }
  return words[0];
}

function intentBoost(action: string | undefined, intent: SearchIntent): number {
  if (!action) return 0;
  const read = READ_ACTIONS.has(action);
  const write = WRITE_ACTIONS.has(action);
  const remove = DELETE_ACTIONS.has(action);
  switch (intent) {
    case "read":
      return read ? 8 : remove ? -3 : write ? -2 : 0;
    case "cleanup":
      return read ? 8 : remove ? 6 : write ? 2 : 0;
    case "delete":
      return remove ? 8 : read ? 2 : write ? -2 : 0;
    case "write":
      return write ? 8 : read ? 2 : remove ? -2 : 0;
    case "unknown":
      return read ? 1 : 0;
  }
}

function collectArgumentNames(schema: unknown, out: Set<string>, depth = 0): void {
  if (depth > 24 || typeof schema !== "object" || schema === null || Array.isArray(schema)) return;
  const record = schema as Record<string, unknown>;
  if (record.properties && typeof record.properties === "object" && !Array.isArray(record.properties)) {
    for (const key of Object.keys(record.properties as Record<string, unknown>)) {
      out.add(key);
    }
  }
  for (const keyword of ["items", "additionalProperties", "contains", "not", "if", "then", "else"]) {
    if (keyword in record) collectArgumentNames(record[keyword], out, depth + 1);
  }
  for (const keyword of ["allOf", "anyOf", "oneOf", "prefixItems"]) {
    const value = record[keyword];
    if (Array.isArray(value)) {
      for (const item of value) collectArgumentNames(item, out, depth + 1);
    }
  }
  for (const keyword of ["properties", "$defs", "definitions", "patternProperties", "dependentSchemas"]) {
    const value = record[keyword];
    if (value && typeof value === "object" && !Array.isArray(value)) {
      for (const child of Object.values(value as Record<string, unknown>)) {
        collectArgumentNames(child, out, depth + 1);
      }
    }
  }
}

interface ToolDocument {
  tool: ToolDefinition;
  nameTokens: string[];
  nameSet: Set<string>;
  descriptionTokens: string[];
  descriptionSet: Set<string>;
  allSet: Set<string>;
  weightedTermFrequency: Map<string, number>;
  weightedLength: number;
  nameNormalized: string;
  rawNameLower: string;
  action: string | undefined;
}

const documentCache = new WeakMap<ToolDefinition, ToolDocument>();

function documentFor(tool: ToolDefinition): ToolDocument {
  const cached = documentCache.get(tool);
  if (cached) return cached;
  const nameTokens = splitIdentifier(tool.name);
  const action = toolActionName(tool.name);
  const afterPrefix = tool.name.includes("__")
    ? tool.name.split("__").slice(1).join("__")
    : tool.name;
  const actionTokens = splitIdentifier(afterPrefix);
  const descriptionTokens = splitIdentifier(tool.description);
  const argNames = new Set<string>();
  collectArgumentNames(tool.inputSchema, argNames);
  const argTokens = [...argNames].flatMap((name) => splitIdentifier(name));

  const weightedTermFrequency = new Map<string, number>();
  const add = (items: readonly string[], weight: number): void => {
    for (const term of items) {
      if (!term) continue;
      weightedTermFrequency.set(term, (weightedTermFrequency.get(term) ?? 0) + weight);
    }
  };
  add(nameTokens, 3);
  add(actionTokens, 2);
  add(descriptionTokens, 1);
  add(argTokens, 0.7);
  const nameSet = new Set(nameTokens);
  const descriptionSet = new Set(descriptionTokens);
  const allSet = new Set(weightedTermFrequency.keys());
  let weightedLength = 0;
  for (const tf of weightedTermFrequency.values()) weightedLength += tf;
  const doc: ToolDocument = {
    tool,
    nameTokens,
    nameSet,
    descriptionTokens,
    descriptionSet,
    allSet,
    weightedTermFrequency,
    weightedLength,
    nameNormalized: nameTokens.join(" "),
    rawNameLower: tool.name.toLowerCase(),
    action,
  };
  documentCache.set(tool, doc);
  return doc;
}

export interface RankedToolMatch {
  tool: ToolDefinition;
  score: number;
  exactName: boolean;
  allQueryTokensInName: boolean;
  allQueryTokensInNameOrDescription: boolean;
  highConfidence: boolean;
}

/**
 * Deterministic BM25 ranking over tool names, actions, descriptions and
 * argument names. Only tools authorized for `identity` enter the corpus, so
 * hidden names or schema details cannot affect rankings or diagnostics.
 */
export function rankToolCatalog(
  catalog: readonly ToolDefinition[],
  query: string,
  identity: ToolExecutionContext["identity"],
  limit = DEFAULT_LIMIT,
): RankedToolMatch[] {
  const cappedLimit = Math.min(Math.max(Math.floor(limit), 1), MAX_LIMIT);
  const authorized = catalog.filter((tool) => authorizeTool(tool, identity).authorized);
  if (authorized.length === 0) return [];
  const queryTerms = queryTokens(query);
  const normalizedQuery = normalize(query);
  if (queryTerms.length === 0) {
    return authorized
      .slice()
      .sort((a, b) => a.name.localeCompare(b.name))
      .slice(0, cappedLimit)
      .map((tool) => ({
        tool,
        score: 1,
        exactName: false,
        allQueryTokensInName: false,
        allQueryTokensInNameOrDescription: false,
        highConfidence: false,
      }));
  }

  const docs = authorized.map(documentFor);
  const documentCount = docs.length;
  const averageLength =
    docs.reduce((sum, doc) => sum + doc.weightedLength, 0) / Math.max(1, documentCount);
  const documentFrequency = new Map<string, number>();
  for (const doc of docs) {
    for (const term of doc.allSet) {
      documentFrequency.set(term, (documentFrequency.get(term) ?? 0) + 1);
    }
  }
  const k1 = 1.2;
  const b = 0.75;
  const intent = classifyIntent(query);
  const querySet = new Set(queryTerms);

  const scored = docs.map((doc) => {
    let score = 0;
    for (const term of queryTerms) {
      const tf = doc.weightedTermFrequency.get(term) ?? 0;
      if (tf <= 0) continue;
      const df = documentFrequency.get(term) ?? 0;
      const idf = Math.log(1 + (documentCount - df + 0.5) / (df + 0.5));
      const denominator = tf + k1 * (1 - b + (b * doc.weightedLength) / Math.max(1, averageLength));
      score += idf * ((tf * (k1 + 1)) / denominator);
    }
    if (score <= 0) {
      // Intent-only matches still surface for broad action queries.
      const intentOnly = intentBoost(doc.action, intent);
      if (intentOnly <= 0) return undefined;
      score = intentOnly * 0.1;
    }

    const exactName =
      doc.rawNameLower === query.trim().toLowerCase() || doc.nameNormalized === normalizedQuery;
    const allQueryTokensInName = queryTerms.every((term) => doc.nameSet.has(term));
    const allQueryTokensInNameOrDescription = queryTerms.every(
      (term) => doc.nameSet.has(term) || doc.descriptionSet.has(term),
    );
    const matchedTerms = queryTerms.filter((term) => doc.allSet.has(term)).length;
    const nameMatchedTerms = queryTerms.filter((term) => doc.nameSet.has(term)).length;
    if (exactName) score += 1000;
    else if (doc.nameNormalized.startsWith(normalizedQuery)) score += 300;
    else if (normalizedQuery.length > 0 && doc.nameNormalized.includes(normalizedQuery)) score += 150;
    if (allQueryTokensInName) score += 100;
    else if (allQueryTokensInNameOrDescription) score += 40;
    score += intentBoost(doc.action, intent);
    // Prefer shorter, more specific names only as a deterministic tie-breaker
    // before the lexical name fallback.
    score -= doc.nameTokens.length * 0.001;
    return {
      tool: doc.tool,
      score,
      exactName,
      allQueryTokensInName,
      allQueryTokensInNameOrDescription,
      matchedTerms,
      nameMatchedTerms,
    };
  });

  const ranked = scored
    .filter((entry): entry is NonNullable<typeof entry> => entry !== undefined)
    .filter((entry) => querySet.size === 0 || entry.score > 0)
    .sort((left, right) => right.score - left.score || left.tool.name.localeCompare(right.tool.name))
    .slice(0, cappedLimit);

  return ranked.map((entry, index) => {
    const isTop = index === 0;
    const clearGapWinner =
      queryTerms.length >= 2 &&
      entry.matchedTerms >= Math.max(2, queryTerms.length - 1) &&
      entry.nameMatchedTerms >= 2 &&
      (ranked.length === 1 || entry.score >= ranked[1]!.score * 1.15);
    const confidence =
      entry.exactName ||
      entry.allQueryTokensInName ||
      (entry.allQueryTokensInNameOrDescription && queryTerms.length >= 2 && isTop) ||
      (isTop && clearGapWinner);
    const { matchedTerms: _matched, nameMatchedTerms: _nameMatched, ...rest } = entry;
    return {
      ...rest,
      highConfidence: isTop && confidence && entry.score > 0,
    };
  });
}

export function searchToolCatalog(
  catalog: readonly ToolDefinition[],
  query: string,
  identity: ToolExecutionContext["identity"],
  limit = DEFAULT_LIMIT,
): ToolDefinition[] {
  return rankToolCatalog(catalog, query, identity, limit).map((entry) => entry.tool);
}

function compactDescription(description: string): string {
  const firstLine = description.split("\n")[0]?.trim() || description.trim();
  return firstLine.length > 180 ? `${firstLine.slice(0, 177)}...` : firstLine;
}

function integrationPrefix(toolName: string): string | undefined {
  if (!toolName.includes("__")) return undefined;
  return toolName.split("__")[0];
}

function integrationKey(prefix: string | undefined): string | undefined {
  if (!prefix) return undefined;
  return prefix.replace(/^mcp_/i, "").toLowerCase();
}

type ProviderGroup = {
  integration: string;
  tools: number;
  actions: string[];
  sampleTools: string[];
};

function buildProviderGroups(
  authorized: readonly ToolDefinition[],
  queryTerm: string,
): ProviderGroup[] {
  const groups = new Map<string, { tools: string[]; actions: Set<string> }>();
  for (const tool of authorized) {
    const prefix = integrationPrefix(tool.name);
    if (!prefix) continue;
    const key = integrationKey(prefix);
    if (!key) continue;
    const keyTokens = splitIdentifier(key);
    if (!keyTokens.includes(queryTerm)) continue;
    const entry = groups.get(key) ?? { tools: [], actions: new Set<string>() };
    entry.tools.push(tool.name);
    const action = toolActionName(tool.name);
    if (action) entry.actions.add(action);
    groups.set(key, entry);
  }
  return [...groups.entries()]
    .map(([integration, entry]) => ({
      integration,
      tools: entry.tools.length,
      actions: [...entry.actions].sort().slice(0, 8),
      sampleTools: entry.tools.sort().slice(0, 5),
    }))
    .sort((left, right) => right.tools - left.tools || left.integration.localeCompare(right.integration))
    .slice(0, 8);
}

/**
 * Built-in discovery tool for agents with a `toolCatalog`.
 *
 * Discovery and activation are separate: results are authorized candidates,
 * broad provider queries return compact groups without loading schemas, and
 * only a high-confidence match is registered for the next model turn. The
 * model then calls the real namespaced tool directly.
 */
export function createToolSearchTool(
  catalog: readonly ToolDefinition[],
  options: ToolSearchOptions = {},
): ToolDefinition {
  const name = options.name ?? "search_tools";
  const defaultLimit = options.defaultLimit ?? DEFAULT_LIMIT;
  const maxLimit = options.maxLimit ?? MAX_LIMIT;

  return {
    name,
    source: "builtin",
    risk: "read",
    displayName: "Search tools",
    description:
      "Search the authorized tool catalog for capabilities that can help with the current task. " +
      "Returns compact candidates and activates high-confidence matches for the next turn. " +
      "Use action + object queries (for example: \"list projects linear workspace\", \"search stash items\") " +
      "or an exact tool name. A provider-only query (for example: \"linear\") returns compact " +
      "groups without loading unrelated schemas. " +
      "If you need to inspect existing data, search for list, search, or get tools. " +
      "Do not guess tool names; search first.",
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "Short keyword query describing the capability you need.",
        },
        limit: {
          type: "number",
          minimum: 1,
          maximum: maxLimit,
          description: `Maximum number of candidates to return (default ${defaultLimit}, max ${maxLimit}).`,
        },
      },
      required: ["query"],
      additionalProperties: false,
    },
    async execute(args: JsonObject, ctx: ToolExecutionContext): Promise<JsonValue> {
      const query = String(args.query ?? "").trim();
      const requested = Number(args.limit ?? defaultLimit);
      const limit = Number.isFinite(requested)
        ? Math.min(Math.max(Math.floor(requested), 1), maxLimit)
        : defaultLimit;
      const allAuthorized = catalog.filter((tool) => authorizeTool(tool, ctx.identity).authorized);
      const queryTerms = queryTokens(query);
      const ranked = rankToolCatalog(catalog, query, ctx.identity, limit);
      const queryNormalized = normalize(query);
      const exactMatch = ranked.some(
        (entry) =>
          entry.tool.name.toLowerCase() === query.toLowerCase() ||
          normalize(entry.tool.name) === queryNormalized,
      );
      const selectionMode = options.selectionMode ?? "selective";
      const providerOnly =
        selectionMode !== "legacy" &&
        !exactMatch &&
        queryTerms.length === 1 &&
        buildProviderGroups(allAuthorized, queryTerms[0]!).length > 0;

      if (providerOnly) {
        const groups = buildProviderGroups(allAuthorized, queryTerms[0]!);
        const discovered = ranked.map((entry) => entry.tool.name);
        ctx.onEvent?.({
          type: "tool.search",
          runId: ctx.runId,
          turn: ctx.turn,
          query,
          matches: discovered,
        });
        return {
          query,
          broad: true,
          groups,
          discovered,
          tools: ranked.map((entry) => ({
            name: entry.tool.name,
            description: compactDescription(entry.tool.description),
          })),
          active: [],
          loaded: [],
          skipped: discovered,
          skippedDetails: discovered.map((toolName) => ({
            name: toolName,
            reason:
              "broad provider query; ask for an action and object or an exact tool name to activate",
          })),
          note:
            `Multiple ${groups[0]?.integration ?? "provider"} tools are available. ` +
            "Ask for an action and object (for example \"list <provider> projects\") " +
            "or use an exact tool name; no schemas were loaded yet.",
        } as unknown as JsonValue;
      }

      const top = ranked[0];
      const toActivate =
        selectionMode === "legacy"
          ? ranked.map((entry) => entry.tool)
          : top?.highConfidence
            ? [top.tool]
            : [];
      const loaded = ctx.registerTools?.(toActivate) ?? toActivate.map((tool) => tool.name);
      const loadedNames = new Set(loaded);
      ctx.onEvent?.({
        type: "tool.search",
        runId: ctx.runId,
        turn: ctx.turn,
        query,
        matches: ranked.map((entry) => entry.tool.name),
      });
      const skippedDetails = ranked
        .filter((entry) => !loadedNames.has(entry.tool.name))
        .map((entry) => {
          const attempted = toActivate.some((tool) => tool.name === entry.tool.name);
          return {
            name: entry.tool.name,
            reason: attempted
              ? "not activated: session tool limit or schema budget was reached; unload older tools or use a narrower query"
              : entry.highConfidence
                ? "not activated: only the top high-confidence match is loaded automatically; use its exact name or a narrower query to activate it"
                : "not activated: lower confidence; use a more specific action and object query or the exact tool name",
          };
        });
      return {
        query,
        broad: false,
        discovered: ranked.map((entry) => entry.tool.name),
        tools: ranked.map((entry) => ({
          name: entry.tool.name,
          description: compactDescription(entry.tool.description),
        })),
        active: [...loaded],
        loaded: [...loaded],
        skipped: skippedDetails.map((entry) => entry.name),
        skippedDetails,
        ...(ranked.length === 0
          ? { note: "No tools matched. Try broader keywords or a provider name." }
          : loaded.length > 0
            ? {
                note:
                  "Active tools are callable on the next turn. Use the exact names; " +
                  "discovered but inactive tools require a more specific query or exact name.",
              }
            : {
                note:
                  "No tool was activated automatically. Use a more specific action and object query, " +
                  "an exact tool name, or inspect the discovered candidates.",
              }),
      } as unknown as JsonValue;
    },
  };
}
