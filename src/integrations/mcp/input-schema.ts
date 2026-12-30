/**
 * MCP tool input schema generation.
 *
 * One of four internal units extracted from `resourceToTools.ts` in
 * v2.11.0. Owns the translation from arc's fieldRules / adapter-generated
 * body schemas into the Zod shapes MCP tools expect.
 *
 * Exports:
 * - `buildInputSchema` — the shape of one CRUD op. A create / update body is the
 *   adapter's schema with `fieldRules` layered on it, the body HTTP validates.
 * - `getAdapterBodies` — pulls `createBody` / `updateBody` from the adapter once.
 * - `listFieldRules` — the filter fields' types: the adapter's, under the host's rules.
 */

import { mergeFieldRuleConstraints } from "@classytic/repo-core/schema";
import { z } from "zod";
import type { ResourceDefinition } from "../../core/defineResource.js";
import {
  bodyFieldsNotOffered,
  type FieldRuleEntry,
  fieldRulesToZod,
  PROJECTION_FIELD,
} from "./fieldRulesToZod.js";
import { jsonSchemaToZodShape } from "./jsonSchemaToZod.js";
import type { CrudOperation } from "./types.js";

type FieldRuleMap = Record<string, FieldRuleEntry>;

export interface AdapterBodies {
  createBody?: Record<string, unknown>;
  updateBody?: Record<string, unknown>;
}

interface InputSchemaOptions {
  hiddenFields?: string[];
  readonlyFields?: string[];
  extraHideFields?: string[];
  filterableFields?: readonly string[];
  allowedOperators?: readonly string[];
  /** The resource's page cap, so the list tool advertises it rather than a literal. */
  maxLimit?: number;
  /** The adapter's generated JSON Schema bodies: the base of create / update inputs and filter types. */
  adapterBodies?: AdapterBodies;
}

/** @param fieldRules the host's `schemaOptions.fieldRules`, layered on the adapter's schemas. */
export function buildInputSchema(
  op: CrudOperation,
  fieldRules: FieldRuleMap | undefined,
  opts: InputSchemaOptions,
): Record<string, z.ZodType> {
  switch (op) {
    case "list":
      return fieldRulesToZod(listFieldRules(fieldRules, opts), {
        mode: "list",
        ...opts,
      });
    case "get":
      // `select` projection — the controller's `getById` honors it exactly as
      // list does (both resolve through QueryResolver). `delete` deliberately
      // stays id-only (nothing to project).
      return { ...getIdShape(), select: PROJECTION_FIELD };
    case "create":
      return bodyShape("create", fieldRules, opts);
    case "update":
      return { ...getIdShape(), ...bodyShape("update", fieldRules, opts) };
    case "delete":
      return getIdShape();
  }
}

/**
 * A create / update body: the adapter's schema with the host's rules layered on it, as over HTTP.
 * A rule never replaces the schema — arc injects one itself for the tenant field, and a body built
 * from the rules alone would lose every field they do not mention. The rules alone describe the
 * body only for fields the adapter does not generate.
 */
function bodyShape(
  mode: "create" | "update",
  fieldRules: FieldRuleMap | undefined,
  opts: InputSchemaOptions,
): Record<string, z.ZodType> {
  const { createBody, updateBody } = opts.adapterBodies ?? {};
  const generated = mode === "create" ? (createBody ?? updateBody) : (updateBody ?? createBody);
  const fromRules = fieldRulesToZod(fieldRules, { mode, ...opts });
  const body = generated && withFieldRules(generated as JsonBody, fieldRules);
  const fromAdapter = jsonSchemaToZodShape(body, mode);
  if (!body || !fromAdapter) return fromRules;

  const shape = { ...fromRules };
  const refused = bodyFieldsNotOffered(fieldRules, mode, opts);
  for (const [name, schema] of Object.entries(fromAdapter)) {
    if (refused.has(name)) continue;
    // An adapter node that says nothing (a Mixed path) leaves the field to a typed rule.
    if (isUntyped(body.properties?.[name]) && fieldRules?.[name]?.type) continue;
    shape[name] = schema;
  }
  return shape;
}

interface JsonNode {
  properties?: Record<string, unknown>;
  items?: JsonNode;
}

interface JsonBody {
  properties?: Record<string, unknown>;
  required?: string[];
}

/** `body` with the rules' constraints, `default` and required-ness; the adapter's own schema is untouched. */
function withFieldRules(body: JsonBody, fieldRules: FieldRuleMap | undefined): JsonBody {
  if (!fieldRules || !body.properties) return body;
  const properties = { ...body.properties };
  const required = new Set(body.required ?? []);
  for (const [name, rule] of Object.entries(fieldRules)) {
    const declared = properties[name];
    if (!declared || typeof declared !== "object") continue;
    const node = structuredClone(declared) as Record<string, unknown>;
    if (rule.default !== undefined && node.default === undefined) node.default = rule.default;
    properties[name] = node;
    if (rule.optional) required.delete(name);
    else if (rule.required) required.add(name);
  }
  const merged = { ...body, properties, required: [...required] };
  mergeFieldRuleConstraints({ createBody: merged }, { fieldRules });
  return merged;
}

const TYPING_KEYWORDS = ["type", "enum", "const", "anyOf", "oneOf", "allOf", "$ref"];

function isUntyped(node: unknown): boolean {
  return !!node && typeof node === "object" && !TYPING_KEYWORDS.some((k) => k in node);
}

function getIdShape(): Record<string, z.ZodType> {
  return { id: z.string().describe("Resource ID") };
}

/**
 * Pull the adapter's `createBody` / `updateBody` schemas, if any.
 * Returns `undefined` when the adapter doesn't generate schemas or throws.
 */
export function getAdapterBodies(resource: ResourceDefinition): AdapterBodies | undefined {
  const adapter = resource.adapter;
  if (!adapter || typeof adapter.generateSchemas !== "function") return undefined;
  try {
    const generated = adapter.generateSchemas(resource.schemaOptions, {
      idField: resource.idField,
      resourceName: resource.name,
    });
    if (!generated || typeof generated !== "object") return undefined;
    const schemas = generated as Record<string, unknown>;
    return {
      createBody: schemas.createBody as Record<string, unknown> | undefined,
      updateBody: schemas.updateBody as Record<string, unknown> | undefined,
    };
  } catch {
    return undefined;
  }
}

/**
 * The rules the list tool types its filters from: the adapter's field types with the host's rules
 * on top, field by field, so a rule without a `type` does not turn a number filter into a string.
 */
function listFieldRules(
  fieldRules: FieldRuleMap | undefined,
  { adapterBodies, filterableFields = [] }: InputSchemaOptions,
): FieldRuleMap | undefined {
  const derived = deriveFieldRules(adapterBodies, filterableFields);
  if (!derived || !fieldRules) return fieldRules ?? derived;
  const merged = { ...derived };
  for (const [name, rule] of Object.entries(fieldRules)) {
    merged[name] = { ...derived[name], ...rule };
  }
  return merged;
}

/**
 * The adapter's body properties as flat rules; `undefined` when it generates none. A declared
 * filter on a nested path (`variant.of`, `lines.sku`) gets a rule under that path.
 */
function deriveFieldRules(
  bodies: AdapterBodies | undefined,
  filterableFields: readonly string[],
): FieldRuleMap | undefined {
  // Prefer createBody (it has required fields), fall back to updateBody.
  const createBody = bodies?.createBody as JsonBody | undefined;
  const properties =
    createBody?.properties ?? (bodies?.updateBody as JsonBody | undefined)?.properties;
  if (!properties || typeof properties !== "object") return undefined;

  const requiredSet = new Set<string>(createBody?.required ?? []);
  const rules: FieldRuleMap = {};

  const nested = filterableFields
    .filter((path) => path.includes(".") && !(path in properties))
    .map((path) => [path, schemaAtPath(properties, path)] as const);

  for (const [name, propSchema] of [...Object.entries(properties), ...nested]) {
    if (!propSchema || typeof propSchema !== "object") continue;
    const prop = propSchema as Record<string, unknown>;
    const rawType = prop.type;
    // JSON Schema "type" can be a string or an array (e.g. ["string","null"]).
    const candidateTypes: string[] = Array.isArray(rawType)
      ? rawType.filter((t): t is string => typeof t === "string")
      : typeof rawType === "string"
        ? [rawType]
        : [];
    const arcType = mapJsonSchemaTypeToArcType(candidateTypes[0]);

    const rule: FieldRuleEntry = { type: arcType };
    if (requiredSet.has(name)) rule.required = true;
    if (typeof prop.description === "string") rule.description = prop.description;
    if (Array.isArray(prop.enum)) rule.enum = prop.enum.filter((v) => typeof v === "string");
    if (typeof prop.minLength === "number") rule.minLength = prop.minLength;
    if (typeof prop.maxLength === "number") rule.maxLength = prop.maxLength;
    if (typeof prop.minimum === "number") rule.min = prop.minimum;
    if (typeof prop.maximum === "number") rule.max = prop.maximum;
    if (typeof prop.pattern === "string") rule.pattern = prop.pattern;

    rules[name] = rule;
  }

  return Object.keys(rules).length > 0 ? rules : undefined;
}

/** The node a dotted path names, looking through arrays into their items; `undefined` when there is none. */
function schemaAtPath(properties: Record<string, unknown>, path: string): unknown {
  let node: JsonNode | undefined = { properties };
  for (const segment of path.split(".")) {
    while (node?.items && !node.properties) node = node.items;
    const children: Record<string, unknown> | undefined = node?.properties;
    node =
      children && Object.hasOwn(children, segment) ? (children[segment] as JsonNode) : undefined;
  }
  return node;
}

function mapJsonSchemaTypeToArcType(jsonType: string | undefined): string {
  switch (jsonType) {
    case "string":
      return "string";
    case "number":
    case "integer":
      return "number";
    case "boolean":
      return "boolean";
    case "array":
      return "array";
    case "object":
      return "object";
    default:
      return "string";
  }
}
