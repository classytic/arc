/**
 * An adapter's JSON Schema body (`createBody` / `updateBody`) → the flat Zod shape an MCP CRUD
 * tool registers, so a resource without `fieldRules` still validates its body over MCP. The node
 * conversion is the shared one in `core/schemaIRZod.ts`; this file only picks the mode: `create`
 * keeps `required` and applies `default`, `update` makes every field optional and applies none.
 */

import type { z } from "zod";
import { jsonSchemaPropertiesToZodShape } from "../../core/schemaIRZod.js";

interface JsonSchemaObject {
  properties?: Record<string, unknown>;
  required?: readonly string[];
}

/** A JSON Schema object body → flat Zod shape; `undefined` when it has no usable properties. */
export function jsonSchemaToZodShape(
  schema: JsonSchemaObject | undefined,
  mode: "create" | "update" = "create",
): Record<string, z.ZodType> | undefined {
  if (!schema || typeof schema !== "object") return undefined;
  if (!schema.properties || typeof schema.properties !== "object") return undefined;
  const shape = jsonSchemaPropertiesToZodShape(
    schema.properties,
    schema.required,
    { path: "", applyDefault: mode === "create" },
    mode === "update",
  );
  return Object.keys(shape).length > 0 ? shape : undefined;
}
