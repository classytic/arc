/**
 * A recursive `$ref` (a `z.json()` value, a tree) converts to a `z.lazy` back-reference: the MCP tool
 * builds instead of overflowing the stack, and every level still validates.
 */
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { normalizeSchemaIR } from "../../../src/core/schemaIR.js";
import { schemaIRToZodShape } from "../../../src/core/schemaIRZod.js";
import { toJsonSchema } from "../../../src/utils/schemaConverter.js";

// The user-preferences PUT body, through the converter `normalizeSchemaIR` itself uses.
const jsonBody = toJsonSchema(z.strictObject({ value: z.json() }), "draft-7", "throw");
const parse = (shape: Record<string, z.ZodType>, value: unknown) =>
  z.strictObject(shape).safeParse(value);

describe("recursive $ref → zod", () => {
  it("a z.json() body (the user-preferences PUT) builds and accepts any JSON value", () => {
    const ir = normalizeSchemaIR(jsonBody);
    expect(ir.properties.value).toEqual({ $ref: "#/definitions/__schema0" });
    const shape = schemaIRToZodShape(ir);

    for (const value of ["x", 1, true, null, [1, ["a", { b: [null] }]], { a: { b: [{ c: 2 }] } }]) {
      expect(parse(shape, { value }).success).toBe(true);
    }
    expect(parse(shape, {}).success).toBe(false);
    expect(parse(shape, { value: 1, extra: 1 }).success).toBe(false);
  });

  it("validates the nested levels of a recursive tree, not just the root", () => {
    const definitions = {
      node: {
        type: "object",
        properties: {
          name: { type: "string", minLength: 1 },
          children: { type: "array", items: { $ref: "#/definitions/node" } },
        },
        required: ["name"],
        additionalProperties: false,
      },
    };
    const shape = schemaIRToZodShape({
      properties: { root: { $ref: "#/definitions/node" } },
      required: ["root"],
      definitions,
    });

    const good = { root: { name: "a", children: [{ name: "b", children: [{ name: "c" }] }] } };
    expect(parse(shape, good).success).toBe(true);
    // Two levels down: a missing name, an empty name, an unknown key, a wrong type.
    expect(parse(shape, { root: { name: "a", children: [{ children: [] }] } }).success).toBe(false);
    expect(
      parse(shape, { root: { name: "a", children: [{ name: "b", children: [{ name: "" }] }] } })
        .success,
    ).toBe(false);
    expect(parse(shape, { root: { name: "a", children: [{ name: "b", x: 1 }] } }).success).toBe(
      false,
    );
    expect(parse(shape, { root: { name: "a", children: [{ name: 3 }] } }).success).toBe(false);
  });

  it("a record's additionalProperties schema validates its values", () => {
    const shape = schemaIRToZodShape({
      properties: { counts: { type: "object", additionalProperties: { type: "integer" } } },
      required: ["counts"],
    });
    expect(parse(shape, { counts: { a: 1, b: 2 } }).success).toBe(true);
    expect(parse(shape, { counts: { a: "1" } }).success).toBe(false);
  });

  it("a definition referenced twice without a cycle converts each use in full", () => {
    const shape = schemaIRToZodShape({
      properties: { from: { $ref: "#/definitions/d" }, to: { $ref: "#/definitions/d" } },
      required: ["from", "to"],
      definitions: { d: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$" } },
    });
    expect(parse(shape, { from: "2026-01-01", to: "2026-02-01" }).success).toBe(true);
    expect(parse(shape, { from: "2026-01-01", to: "soon" }).success).toBe(false);
  });

  it("the shape converts back to JSON Schema (what the MCP SDK sends in tools/list)", () => {
    const shape = schemaIRToZodShape(normalizeSchemaIR(jsonBody));
    expect(() => z.toJSONSchema(z.strictObject(shape))).not.toThrow();
  });
});
