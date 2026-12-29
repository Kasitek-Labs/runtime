import { describe, expect, it } from "vitest";
import type { JsonSchema } from "../src/contracts/index.js";
import { validateJsonSchema } from "../src/policy/index.js";

describe("validateJsonSchema", () => {
  const viewSchema: JsonSchema = {
    type: "object",
    required: ["view"],
    additionalProperties: false,
    properties: {
      limit: { type: "integer", minimum: 1 },
      view: {
        oneOf: [
          {
            type: "object",
            required: ["type"],
            additionalProperties: false,
            properties: {
              type: { const: "All" },
            },
          },
          {
            type: "object",
            required: ["type", "teamId"],
            additionalProperties: false,
            properties: {
              type: { const: "Team" },
              teamId: { type: "string", minLength: 1 },
            },
          },
          {
            type: "object",
            required: ["type"],
            additionalProperties: false,
            properties: {
              type: { const: "MyActivity" },
            },
          },
        ],
      },
    },
  };

  it("validates oneOf discriminated unions using const", () => {
    expect(validateJsonSchema({ view: { type: "All" }, limit: 50 }, viewSchema)).toEqual({
      valid: true,
      issues: [],
    });
    expect(validateJsonSchema({ view: { type: "Team", teamId: "t1" } }, viewSchema)).toEqual({
      valid: true,
      issues: [],
    });
    expect(validateJsonSchema({ view: { type: "MyActivity" } }, viewSchema)).toEqual({
      valid: true,
      issues: [],
    });
  });

  it("reports closest-branch hints when oneOf or anyOf matches zero branches", () => {
    const oneOfResult = validateJsonSchema({ view: { type: "Team" } }, viewSchema);
    expect(oneOfResult.valid).toBe(false);
    expect(oneOfResult.issues[0]?.message).toContain("matched 0; closest branch:");
    expect(oneOfResult.issues[0]?.message).toContain("$.view.teamId: missing required property");

    const anyOfSchema: JsonSchema = {
      anyOf: [
        {
          type: "object",
          required: ["kind", "count"],
          properties: {
            kind: { enum: ["counter"] },
            count: { type: "integer" },
          },
        },
        {
          type: "object",
          required: ["kind", "label"],
          properties: {
            kind: { enum: ["tag"] },
            label: { type: "string" },
          },
        },
      ],
    };
    const anyOfResult = validateJsonSchema({ kind: "tag" }, anyOfSchema);
    expect(anyOfResult.valid).toBe(false);
    expect(anyOfResult.issues[0]?.message).toContain(
      "value does not match any allowed schema (closest branch: $.label: missing required property)",
    );

    const overlapSchema: JsonSchema = {
      oneOf: [{ type: "number" }, { type: "integer" }],
    };
    const overlapResult = validateJsonSchema(4, overlapSchema);
    expect(overlapResult.valid).toBe(false);
    expect(overlapResult.issues[0]?.message).toBe("value must match exactly one schema (matched 2)");
  });

  it("supports union type arrays and applies matching runtime constraints", () => {
    const nullableString: JsonSchema = { type: ["string", "null"], minLength: 3 };
    expect(validateJsonSchema("abc", nullableString).valid).toBe(true);
    expect(validateJsonSchema(null, nullableString).valid).toBe(true);

    const badType = validateJsonSchema(42, nullableString);
    expect(badType.valid).toBe(false);
    expect(badType.issues[0]?.message).toBe("expected string or null");

    const tooShort = validateJsonSchema("ab", nullableString);
    expect(tooShort.valid).toBe(false);
    expect(tooShort.issues[0]?.message).toBe("string length must be >= 3");

    const nullableInt: JsonSchema = { type: ["integer", "null"], minimum: 1 };
    expect(validateJsonSchema(2, nullableInt).valid).toBe(true);
    expect(validateJsonSchema(null, nullableInt).valid).toBe(true);
    expect(validateJsonSchema(1.5, nullableInt).issues[0]?.message).toBe("expected integer or null");
    expect(validateJsonSchema(0, nullableInt).issues[0]?.message).toBe("value must be >= 1");
  });

  it("handles falsy const values and schema-valued additionalProperties", () => {
    expect(validateJsonSchema(false, { const: false }).valid).toBe(true);
    expect(validateJsonSchema(true, { const: false }).issues[0]?.message).toBe("expected false");

    expect(validateJsonSchema(0, { const: 0 }).valid).toBe(true);
    expect(validateJsonSchema(1, { const: 0 }).issues[0]?.message).toBe("expected 0");

    expect(validateJsonSchema("", { const: "" }).valid).toBe(true);
    expect(validateJsonSchema("x", { const: "" }).issues[0]?.message).toBe('expected ""');

    expect(validateJsonSchema(null, { const: null }).valid).toBe(true);
    expect(validateJsonSchema(false, { const: null }).issues[0]?.message).toBe("expected null");

    const mapSchema: JsonSchema = {
      type: "object",
      properties: {
        name: { type: "string" },
      },
      additionalProperties: {
        type: "integer",
        minimum: 0,
      },
    };
    expect(validateJsonSchema({ name: "scores", a: 1, b: 0 }, mapSchema).valid).toBe(true);
    const badExtra = validateJsonSchema({ name: "scores", a: 1, b: -2, c: "bad" }, mapSchema);
    expect(badExtra.valid).toBe(false);
    expect(badExtra.issues).toEqual([
      { path: "$.b", message: "value must be >= 0" },
      { path: "$.c", message: "expected integer" },
    ]);
  });

  it("uses deep equality for enum and validates $ref with definitions and sibling constraints", () => {
    const enumSchema: JsonSchema = {
      enum: [{ a: 1, b: 2 }, [1, { x: true }]],
    };
    expect(validateJsonSchema({ b: 2, a: 1 }, enumSchema).valid).toBe(true);
    expect(validateJsonSchema([1, { x: true }], enumSchema).valid).toBe(true);
    expect(validateJsonSchema([1, { x: false }], enumSchema).valid).toBe(false);

    const refSchema: JsonSchema = {
      definitions: {
        NonEmptyString: { type: "string", minLength: 1 },
      },
      type: "object",
      required: ["code"],
      properties: {
        code: {
          $ref: "#/definitions/NonEmptyString",
          maxLength: 4,
        },
      },
    };
    expect(validateJsonSchema({ code: "ab" }, refSchema).valid).toBe(true);
    expect(validateJsonSchema({ code: "" }, refSchema).issues).toEqual([
      { path: "$.code", message: "string length must be >= 1" },
    ]);
    expect(validateJsonSchema({ code: "abcdef" }, refSchema).issues).toEqual([
      { path: "$.code", message: "string length must be <= 4" },
    ]);
  });
});
