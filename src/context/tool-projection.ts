/**
 * Model-facing schema projection.
 *
 * Projection only removes safe, non-validating JSON Schema annotations so a
 * provider-facing tool schema fits a smaller request budget. Argument
 * validation always uses the original schema held by the execution side; a
 * projected schema never silently changes which arguments are accepted.
 */
import type { JsonSchema, ToolSchemaEntry } from "../contracts/index.js";

/**
 * Bump when the projection rules change. Cached model-facing representations
 * are keyed by schema digest, adapter and this version.
 */
export const TOOL_PROJECTION_VERSION = 1;

/**
 * Annotations that never affect instance validation. Deliberately excludes
 * `title` and `examples` as property names: keys inside `properties` are data
 * fields, and only keywords are removed.
 */
export const SAFE_PROJECTION_ANNOTATIONS: ReadonlySet<string> = new Set([
  "$comment",
  "$schema",
  "$id",
  "$anchor",
  "$dynamicAnchor",
  "deprecated",
  "readOnly",
  "writeOnly",
  "contentMediaType",
  "contentEncoding",
  "examples",
  "default",
  "discriminator",
  "externalDocs",
]);

const SCHEMA_MAP_KEYWORDS = new Set([
  "properties",
  "patternProperties",
  "dependentSchemas",
  "definitions",
  "$defs",
]);

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Stable key order so the same schema always serializes identically. */
export function stableJsonKeyOrder(schema: JsonSchema): JsonSchema {
  if (!isRecord(schema)) return schema;
  const ordered: JsonRecord = {};
  for (const key of Object.keys(schema).sort()) {
    const value = (schema as JsonRecord)[key];
    if (value === undefined) continue;
    ordered[key] = value;
  }
  return ordered as JsonSchema;
}

function stableDeep(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableDeep);
  if (isRecord(value)) {
    const ordered: JsonRecord = {};
    for (const key of Object.keys(value).sort()) {
      const entry = value[key];
      if (entry === undefined) continue;
      ordered[key] = stableDeep(entry);
    }
    return ordered;
  }
  return value;
}

function projectSchema(schema: unknown, depth: number): unknown {
  if (!isRecord(schema) || depth > 64) return stableDeep(schema);
  const out: JsonRecord = {};
  for (const key of Object.keys(schema).sort()) {
    const value = schema[key];
    if (value === undefined) continue;
    if ((SAFE_PROJECTION_ANNOTATIONS.has(key) && key !== "default") || key === "title") {
      // `title` and `examples` are annotation keywords at schema level. They
      // are skipped only here, never inside `properties`, where either name
      // may be a real argument field. `default` is a validation-adjacent
      // value and is preserved conservatively.
      continue;
    }
    if (SCHEMA_MAP_KEYWORDS.has(key) && isRecord(value)) {
      const map: JsonRecord = {};
      for (const mapKey of Object.keys(value).sort()) {
        map[mapKey] = projectSchema((value as JsonRecord)[mapKey], depth + 1);
      }
      out[key] = map;
      continue;
    }
    if (key === "items" || key === "contains" || key === "not" || key === "if" || key === "then" || key === "else" || key === "additionalProperties" || key === "propertyNames" || key === "unevaluatedProperties" || key === "unevaluatedItems" || key === "additionalItems") {
      out[key] = Array.isArray(value) ? value.map((item) => projectSchema(item, depth + 1)) : projectSchema(value, depth + 1);
      continue;
    }
    if (key === "prefixItems" && Array.isArray(value)) {
      out[key] = value.map((item) => projectSchema(item, depth + 1));
      continue;
    }
    if ((key === "allOf" || key === "anyOf" || key === "oneOf") && Array.isArray(value)) {
      out[key] = value.map((item) => projectSchema(item, depth + 1));
      continue;
    }
    if ((key === "dependentRequired" || key === "dependencies") && isRecord(value)) {
      out[key] = stableDeep(value);
      continue;
    }
    out[key] = stableDeep(value);
  }
  return out;
}

export interface ProjectedToolSchema {
  name: string;
  description: string;
  inputSchema: JsonSchema;
}

/**
 * Project one tool schema into a model-facing representation. Property names,
 * `required`, enums, defaults, constraints, `$ref`/`$defs` and composition are
 * preserved; only annotations are dropped.
 */
export function projectToolSchema(tool: ToolSchemaEntry): ProjectedToolSchema {
  return {
    name: tool.name,
    description: tool.description,
    inputSchema: projectSchema(tool.inputSchema, 0) as JsonSchema,
  };
}

function stableStringify(value: unknown): string {
  return JSON.stringify(stableDeep(value));
}

function digestString(input: string): string {
  let hash = 2166136261;
  for (let index = 0; index < input.length; index += 1) {
    hash ^= input.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16);
}

/** Stable digest of the canonical tool schema, independent of key order. */
export function toolSchemaDigest(tool: Pick<ToolSchemaEntry, "name" | "description" | "inputSchema">): string {
  return digestString(
    stableStringify({
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema,
    }),
  );
}

const projectionCache = new Map<string, ProjectedToolSchema>();
const PROJECTION_CACHE_LIMIT = 2048;

/**
 * Project a tool schema with a bounded cache keyed by schema digest, adapter
 * identity and projection version. Execution keeps the original schema.
 */
export function projectToolSchemaCached(
  tool: ToolSchemaEntry,
  adapterId = "default",
): ProjectedToolSchema {
  const key = `${adapterId}:${TOOL_PROJECTION_VERSION}:${toolSchemaDigest(tool)}`;
  const cached = projectionCache.get(key);
  if (cached) {
    // Refresh LRU position.
    projectionCache.delete(key);
    projectionCache.set(key, cached);
    return cached;
  }
  const projected = projectToolSchema(tool);
  projectionCache.set(key, projected);
  if (projectionCache.size > PROJECTION_CACHE_LIMIT) {
    const oldest = projectionCache.keys().next().value;
    if (oldest !== undefined) projectionCache.delete(oldest);
  }
  return projected;
}

export interface ProjectionFits {
  fits: boolean;
  projected: ProjectedToolSchema[];
  /** Tools whose projected schema still does not fit. */
  oversized: string[];
}

/**
 * Project tools and report which ones still exceed `maxTokens` on their own.
 * A tool that cannot fit even after projection is a precise limitation: the
 * caller must not weaken its validation to make it fit.
 */
export function projectToolSchemas(
  tools: readonly ToolSchemaEntry[],
  estimate: (tool: ProjectedToolSchema) => number,
  maxTokens: number,
): ProjectionFits {
  const projected = tools.map(projectToolSchema);
  const oversized = projected
    .filter((tool) => estimate(tool) > maxTokens)
    .map((tool) => tool.name);
  return { fits: oversized.length === 0, projected, oversized };
}
