import type { JsonObject, JsonSchema, JsonSchemaType, JsonValue } from "../contracts/index.js";

export interface SchemaValidationIssue {
  path: string;
  message: string;
}

export interface SchemaValidationResult {
  valid: boolean;
  issues: SchemaValidationIssue[];
}

function isPlainObject(val: unknown): val is JsonObject {
  return typeof val === "object" && val !== null && !Array.isArray(val);
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") {
    return false;
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!deepEqual(a[i], b[i])) return false;
    }
    return true;
  }
  if (!isPlainObject(a) || !isPlainObject(b)) return false;
  const aKeys = Object.keys(a);
  const bKeys = Object.keys(b);
  if (aKeys.length !== bKeys.length) return false;
  for (const key of aKeys) {
    if (!Object.prototype.hasOwnProperty.call(b, key)) return false;
    if (!deepEqual(a[key], b[key])) return false;
  }
  return true;
}

function matchesSchemaType(value: unknown, type: JsonSchemaType): boolean {
  switch (type) {
    case "null":
      return value === null;
    case "boolean":
      return typeof value === "boolean";
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "integer":
      return typeof value === "number" && Number.isFinite(value) && Number.isInteger(value);
    case "array":
      return Array.isArray(value);
    case "object":
      return isPlainObject(value);
  }
}

function unwrapRef(schema: JsonSchema, root: JsonSchema): JsonSchema {
  let current = schema;
  for (let i = 0; i < 8 && current.$ref; i += 1) {
    const resolved = resolveRef(current.$ref, root);
    if (!resolved) break;
    current = resolved;
  }
  return current;
}

function matchesDiscriminator(value: JsonObject, branch: JsonSchema, root: JsonSchema): boolean {
  const resolved = unwrapRef(branch, root);
  if (!resolved.properties) return false;
  for (const [propKey, propSchema] of Object.entries(resolved.properties)) {
    if (!(propKey in value)) continue;
    const resolvedProp = unwrapRef(propSchema, root);
    if (
      Object.prototype.hasOwnProperty.call(resolvedProp, "const") &&
      resolvedProp.const !== undefined &&
      deepEqual(value[propKey], resolvedProp.const)
    ) {
      return true;
    }
    if (
      resolvedProp.enum &&
      resolvedProp.enum.length === 1 &&
      deepEqual(value[propKey], resolvedProp.enum[0])
    ) {
      return true;
    }
  }
  return false;
}

function pickClosestBranchHints(
  value: unknown,
  branches: readonly JsonSchema[],
  trials: readonly (readonly SchemaValidationIssue[])[],
  root: JsonSchema,
): string {
  if (trials.length === 0) return "";
  const isObj = isPlainObject(value);
  let bestIndex = -1;
  let bestMatchedDiscriminator = false;
  let bestIssueCount = Number.POSITIVE_INFINITY;

  for (let i = 0; i < trials.length; i += 1) {
    const trial = trials[i]!;
    const branch = branches[i]!;
    const discriminatorMatched = isObj && matchesDiscriminator(value, branch, root);
    if (
      bestIndex === -1 ||
      (discriminatorMatched && !bestMatchedDiscriminator) ||
      (discriminatorMatched === bestMatchedDiscriminator && trial.length < bestIssueCount)
    ) {
      bestIndex = i;
      bestMatchedDiscriminator = discriminatorMatched;
      bestIssueCount = trial.length;
    }
  }

  return trials[bestIndex]!
    .slice(0, 3)
    .map((issue) => `${issue.path}: ${issue.message}`)
    .join("; ");
}

function resolveRef(ref: string, root: JsonSchema): JsonSchema | undefined {
  if (!ref.startsWith("#/")) return undefined;
  const parts = ref.slice(2).split("/").map((part) => part.replace(/~1/g, "/").replace(/~0/g, "~"));
  let current: unknown = root;
  for (const part of parts) {
    if (!isPlainObject(current)) return undefined;
    current = current[part];
  }
  return isPlainObject(current) ? (current as JsonSchema) : undefined;
}

function validateFormat(value: string, format: string): string | undefined {
  switch (format) {
    case "email":
      return /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(value) ? undefined : "expected email";
    case "uri":
    case "url":
      try {
        new URL(value);
        return undefined;
      } catch {
        return "expected URI";
      }
    case "uuid":
      return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)
        ? undefined
        : "expected UUID";
    case "date-time":
      return Number.isNaN(Date.parse(value)) ? "expected date-time" : undefined;
    default:
      return undefined;
  }
}

function validateNode(
  value: unknown,
  schema: JsonSchema,
  path: string,
  issues: SchemaValidationIssue[],
  root: JsonSchema,
  depth = 0,
): void {
  if (depth > 32) {
    issues.push({ path, message: "schema nesting too deep" });
    return;
  }

  if (schema.$ref) {
    const resolved = resolveRef(schema.$ref, root);
    if (!resolved) {
      issues.push({ path, message: `unresolved $ref ${schema.$ref}` });
      return;
    }
    validateNode(value, resolved, path, issues, root, depth + 1);
    if (Object.keys(schema).every((key) => key === "$ref")) {
      return;
    }
  }

  if (schema.allOf) {
    for (const sub of schema.allOf) {
      validateNode(value, sub, path, issues, root, depth + 1);
    }
  }

  if (schema.anyOf) {
    const trials: SchemaValidationIssue[][] = [];
    let matched = false;
    for (const sub of schema.anyOf) {
      const trial: SchemaValidationIssue[] = [];
      validateNode(value, sub, path, trial, root, depth + 1);
      if (trial.length === 0) {
        matched = true;
        break;
      }
      trials.push(trial);
    }
    if (!matched) {
      const hints = pickClosestBranchHints(value, schema.anyOf, trials, root);
      issues.push({
        path,
        message: hints
          ? `value does not match any allowed schema (closest branch: ${hints})`
          : "value does not match any allowed schema",
      });
    }
  }

  if (schema.oneOf) {
    const trials: SchemaValidationIssue[][] = [];
    let matches = 0;
    for (const sub of schema.oneOf) {
      const trial: SchemaValidationIssue[] = [];
      validateNode(value, sub, path, trial, root, depth + 1);
      if (trial.length === 0) matches += 1;
      trials.push(trial);
    }
    if (matches === 0) {
      const hints = pickClosestBranchHints(value, schema.oneOf, trials, root);
      issues.push({
        path,
        message: hints
          ? `value must match exactly one schema (matched 0; closest branch: ${hints})`
          : "value must match exactly one schema (matched 0)",
      });
    } else if (matches > 1) {
      issues.push({ path, message: `value must match exactly one schema (matched ${matches})` });
    }
  }

  if (Object.prototype.hasOwnProperty.call(schema, "const") && schema.const !== undefined) {
    if (!deepEqual(value, schema.const)) {
      issues.push({ path, message: `expected ${JSON.stringify(schema.const)}` });
      return;
    }
  }

  if (schema.enum && !schema.enum.some((entry) => deepEqual(value, entry))) {
    const formatted = schema.enum.map((entry) =>
      typeof entry === "object" && entry !== null ? JSON.stringify(entry) : String(entry),
    );
    issues.push({ path, message: `expected one of [${formatted.join(", ")}]` });
    return;
  }

  let effectiveType: JsonSchemaType | undefined;
  if (Array.isArray(schema.type)) {
    if (!schema.type.some((t) => matchesSchemaType(value, t))) {
      issues.push({ path, message: `expected ${schema.type.join(" or ")}` });
      return;
    }
    if (value === null) {
      return;
    }
    if (typeof value === "string") effectiveType = "string";
    else if (typeof value === "number") effectiveType = "number";
    else if (Array.isArray(value)) effectiveType = "array";
    else if (isPlainObject(value)) effectiveType = "object";
    else return;
  } else if (typeof schema.type === "string") {
    effectiveType = schema.type;
  }

  if (effectiveType === "null") {
    if (value !== null) issues.push({ path, message: "expected null" });
    return;
  }

  if (effectiveType === "boolean") {
    if (typeof value !== "boolean") issues.push({ path, message: "expected boolean" });
    return;
  }

  if (effectiveType === "string" || (effectiveType === undefined && typeof value === "string")) {
    if (typeof value !== "string") {
      issues.push({ path, message: "expected string" });
      return;
    }
    if (schema.minLength !== undefined && value.length < schema.minLength) {
      issues.push({ path, message: `string length must be >= ${schema.minLength}` });
    }
    if (schema.maxLength !== undefined && value.length > schema.maxLength) {
      issues.push({ path, message: `string length must be <= ${schema.maxLength}` });
    }
    if (schema.pattern !== undefined) {
      try {
        if (!new RegExp(schema.pattern).test(value)) {
          issues.push({ path, message: `string must match pattern ${schema.pattern}` });
        }
      } catch {
        // Invalid host-supplied patterns are ignored rather than crashing validation.
      }
    }
    if (schema.format !== undefined) {
      const formatIssue = validateFormat(value, schema.format);
      if (formatIssue) issues.push({ path, message: formatIssue });
    }
    if (effectiveType === "string") return;
  }

  if (
    effectiveType === "number" ||
    effectiveType === "integer" ||
    (effectiveType === undefined && typeof value === "number" && Number.isFinite(value))
  ) {
    if (typeof value !== "number" || !Number.isFinite(value)) {
      issues.push({ path, message: `expected ${effectiveType}` });
      return;
    }
    if (effectiveType === "integer" && !Number.isInteger(value)) {
      issues.push({ path, message: "expected integer" });
    }
    if (schema.minimum !== undefined && value < schema.minimum) {
      issues.push({ path, message: `value must be >= ${schema.minimum}` });
    }
    if (schema.maximum !== undefined && value > schema.maximum) {
      issues.push({ path, message: `value must be <= ${schema.maximum}` });
    }
    if (effectiveType === "number" || effectiveType === "integer") return;
  }

  if (effectiveType === "array" || (effectiveType === undefined && Array.isArray(value))) {
    if (!Array.isArray(value)) {
      issues.push({ path, message: "expected array" });
      return;
    }
    if (schema.items) {
      for (let i = 0; i < value.length; i += 1) {
        validateNode(value[i], schema.items, `${path}[${i}]`, issues, root, depth + 1);
      }
    }
    if (effectiveType === "array") return;
  }

  if (
    effectiveType === "object" ||
    (effectiveType === undefined &&
      (schema.properties || schema.required || (isPlainObject(schema.additionalProperties) && isPlainObject(value))))
  ) {
    if (!isPlainObject(value)) {
      issues.push({ path, message: "expected object" });
      return;
    }
    const props = schema.properties ?? {};
    if (schema.required) {
      for (const reqKey of schema.required) {
        if (!(reqKey in value) || value[reqKey] === undefined) {
          issues.push({ path: `${path}.${reqKey}`, message: "missing required property" });
        }
      }
    }
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(value)) {
        if (!(key in props)) {
          issues.push({ path: `${path}.${key}`, message: "unexpected additional property" });
        }
      }
    } else if (isPlainObject(schema.additionalProperties)) {
      for (const key of Object.keys(value)) {
        if (!(key in props) && value[key] !== undefined) {
          validateNode(
            value[key],
            schema.additionalProperties as JsonSchema,
            `${path}.${key}`,
            issues,
            root,
            depth + 1,
          );
        }
      }
    }
    for (const [key, propSchema] of Object.entries(props)) {
      if (key in value && value[key] !== undefined) {
        validateNode(value[key], propSchema, `${path}.${key}`, issues, root, depth + 1);
      }
    }
  }
}

export function validateJsonSchema(
  value: JsonValue | unknown,
  schema: JsonSchema,
): SchemaValidationResult {
  const issues: SchemaValidationIssue[] = [];
  validateNode(value, schema, "$", issues, schema);
  return { valid: issues.length === 0, issues };
}
