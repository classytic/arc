/**
 * JSON Schema → Zod for MCP tool inputs: the ONE node converter every tool path uses (action and
 * route schemas through the IR here, adapter bodies through `integrations/mcp/jsonSchemaToZod`).
 * It keeps `integer`, bounds, `default`, `pattern` and descriptions; it invents nothing, and an
 * invalid `pattern` throws at tool build. Its own module because only MCP code needs zod at runtime
 * (`schemaIR.ts` loads at every actions-bearing boot, where zod is an optional peer).
 */

import { z } from "zod";
import { bootError } from "../utils/bootError.js";
import { localRefKey } from "../utils/schemaRefs.js";
import type { SchemaIR } from "./schemaIR.js";

/** How a node converts: where it sits (for errors), whether `default` applies, local `$ref` targets. */
export interface JsonSchemaZodOptions {
  /** Dotted property path, named in a build-time error. */
  readonly path: string;
  /** Apply `default` (a create body, an action, a route input); never on an update or a filter. */
  readonly applyDefault: boolean;
  readonly definitions?: SchemaIR["definitions"];
  /** Definitions being converted on this path: a `$ref` back into one is a cycle, built as `z.lazy`. */
  readonly refsInProgress?: Map<string, { schema?: z.ZodType }>;
}

type Node = Record<string, unknown>;

/**
 * Emit a flat Zod shape from the IR (the MCP SDK wraps it in `z.object()`).
 * `additionalProperties: false` is applied by the caller (`shouldRejectAdditionalProperties`).
 */
export function schemaIRToZodShape(ir: SchemaIR): Record<string, z.ZodType> {
  return jsonSchemaPropertiesToZodShape(ir.properties, ir.required, {
    path: "",
    applyDefault: true,
    definitions: ir.definitions,
  });
}

/** A `properties` map → flat shape: required stays required, a defaulted field is optional input. */
export function jsonSchemaPropertiesToZodShape(
  properties: Readonly<Record<string, unknown>>,
  required: readonly string[] | undefined,
  options: JsonSchemaZodOptions,
  /** Every field optional (an update body) regardless of `required`. */
  allOptional = false,
): Record<string, z.ZodType> {
  const requiredSet = new Set(allOptional ? [] : (required ?? []));
  const shape: Record<string, z.ZodType> = {};
  for (const [name, declared] of Object.entries(properties)) {
    if (!declared || typeof declared !== "object") continue;
    const node = jsonSchemaNodeToZod(declared as Node, {
      ...options,
      path: options.path ? `${options.path}.${name}` : name,
    });
    shape[name] =
      requiredSet.has(name) || hasAppliedDefault(declared as Node, options)
        ? node
        : node.optional();
  }
  return shape;
}

/** Convert one JSON Schema node. Unknown or absent `type` accepts anything, as AJV does. */
export function jsonSchemaNodeToZod(declared: Node, options: JsonSchemaZodOptions): z.ZodType {
  const key = localRefKeyOf(declared);
  if (key === undefined || !options.definitions?.[key]) return convertNode(declared, options);
  // A recursive definition (`z.json()`, a tree) refers back to itself: the back-reference is a
  // `z.lazy` to the schema being built, so the converted schema validates every level.
  const inProgress = options.refsInProgress ?? new Map<string, { schema?: z.ZodType }>();
  const open = inProgress.get(key);
  if (open) {
    const lazy = z.lazy(() => open.schema as z.ZodType);
    return typeof declared.description === "string" ? lazy.describe(declared.description) : lazy;
  }
  const slot: { schema?: z.ZodType } = {};
  inProgress.set(key, slot);
  try {
    slot.schema = convertNode(declared, { ...options, refsInProgress: inProgress });
    return slot.schema;
  } finally {
    inProgress.delete(key);
  }
}

function convertNode(declared: Node, options: JsonSchemaZodOptions): z.ZodType {
  const node = resolveLocalRef(declared, options.definitions);
  const withMeta = (schema: z.ZodType): z.ZodType => {
    let out = schema;
    if (hasAppliedDefault(node, options)) out = out.default(node.default as never);
    return typeof node.description === "string" && node.description.length > 0
      ? out.describe(node.description)
      : out;
  };

  if (typeof node.$ref === "string") return withMeta(z.unknown());

  // Every branch, never the first: a union narrowed to one arm refuses the input the others accept.
  for (const key of ["oneOf", "anyOf"] as const) {
    const branches = node[key];
    if (Array.isArray(branches) && branches.length > 0) {
      const arms = branches.map((b) =>
        jsonSchemaNodeToZod(b as Node, { ...options, applyDefault: false }),
      );
      const [first, second, ...rest] = arms;
      return withMeta(
        second === undefined
          ? (first as z.ZodType)
          : z.union([first as z.ZodType, second, ...rest]),
      );
    }
  }
  if (Object.hasOwn(node, "const") && isLiteral(node.const)) {
    return withMeta(z.literal(node.const as z.core.util.Literal));
  }
  const allOf = node.allOf;
  if (Array.isArray(allOf) && allOf.length > 0) {
    // The last branch usually carries the structure; earlier ones add constraints.
    return withMeta(
      jsonSchemaNodeToZod(allOf[allOf.length - 1] as Node, { ...options, applyDefault: false }),
    );
  }

  const types = (Array.isArray(node.type) ? node.type : [node.type]).filter(
    (t): t is string => typeof t === "string",
  );
  const nullable = types.includes("null");
  const nullableIf = (schema: z.ZodType) => (nullable ? schema.nullable() : schema);

  if (Array.isArray(node.enum) && node.enum.length > 0) {
    const values = node.enum as unknown[];
    const strings = values.filter((v): v is string => typeof v === "string");
    const base =
      strings.length === values.length
        ? z.enum(strings as [string, ...string[]])
        : z.literal(values.filter(isLiteral) as [z.core.util.Literal, ...z.core.util.Literal[]]);
    return withMeta(nullableIf(base));
  }

  const type = types.find((t) => t !== "null");
  switch (type) {
    case "string":
      return withMeta(nullableIf(stringNode(node, options.path)));
    case "integer":
      return withMeta(nullableIf(bounded(z.int(), node)));
    case "number":
      return withMeta(nullableIf(bounded(z.number(), node)));
    case "boolean":
      return withMeta(nullableIf(z.boolean()));
    case "array": {
      const items = node.items;
      const item =
        items && typeof items === "object" && !Array.isArray(items)
          ? jsonSchemaNodeToZod(items as Node, { ...options, path: `${options.path}[]` })
          : z.unknown();
      let arr = z.array(item);
      if (typeof node.minItems === "number") arr = arr.min(node.minItems);
      if (typeof node.maxItems === "number") arr = arr.max(node.maxItems);
      return withMeta(nullableIf(arr));
    }
    case "object":
      return withMeta(nullableIf(objectNode(node, options)));
    default:
      return withMeta(types.length === 1 && nullable ? z.null() : z.unknown());
  }
}

function hasAppliedDefault(node: Node, options: JsonSchemaZodOptions): boolean {
  return options.applyDefault && Object.hasOwn(node, "default");
}

function isLiteral(v: unknown): boolean {
  return ["string", "number", "boolean", "bigint"].includes(typeof v) || v === null;
}

function stringNode(node: Node, path: string): z.ZodType {
  const format = node.format;
  let s: z.ZodString | z.ZodStringFormat =
    format === "email"
      ? z.email()
      : format === "uuid"
        ? z.uuid()
        : format === "uri" || format === "url"
          ? z.url()
          : z.string();
  if (typeof node.minLength === "number") s = s.min(node.minLength);
  if (typeof node.maxLength === "number") s = s.max(node.maxLength);
  if (typeof node.pattern === "string") s = s.regex(compilePattern(node.pattern, path));
  return s;
}

/** An invalid pattern is an authoring error: refuse the tool rather than drop the constraint. */
export function compilePattern(pattern: string, path: string): RegExp {
  try {
    return new RegExp(pattern);
  } catch (err) {
    throw bootError({
      code: "mcp-invalid-pattern",
      message:
        `[Arc/MCP] property '${path || "(root)"}': invalid pattern ${JSON.stringify(pattern)} ` +
        `(${err instanceof Error ? err.message : String(err)})`,
      fix: "fix the regex in the schema",
    });
  }
}

function bounded<T extends z.ZodNumber | z.ZodNumberFormat>(base: T, node: Node): z.ZodType {
  let n: z.ZodNumber | z.ZodNumberFormat = base;
  if (typeof node.minimum === "number") n = n.min(node.minimum);
  if (typeof node.maximum === "number") n = n.max(node.maximum);
  if (typeof node.exclusiveMinimum === "number") n = n.gt(node.exclusiveMinimum);
  if (typeof node.exclusiveMaximum === "number") n = n.lt(node.exclusiveMaximum);
  if (typeof node.multipleOf === "number") n = n.multipleOf(node.multipleOf);
  return n;
}

/** Declared properties → typed object (strict when `additionalProperties: false`, else loose, as AJV). */
function objectNode(node: Node, options: JsonSchemaZodOptions): z.ZodType {
  const properties = node.properties;
  if (properties && typeof properties === "object" && Object.keys(properties).length > 0) {
    const shape = jsonSchemaPropertiesToZodShape(
      properties as Record<string, unknown>,
      Array.isArray(node.required) ? (node.required as string[]) : undefined,
      options,
    );
    return node.additionalProperties === false ? z.strictObject(shape) : z.looseObject(shape);
  }
  const extra = node.additionalProperties;
  return z.record(
    z.string(),
    extra && typeof extra === "object"
      ? jsonSchemaNodeToZod(extra as Node, { ...options, path: `${options.path}.*` })
      : z.unknown(),
  );
}

/**
 * The definition a property's local `$ref` names (bare, or the `allOf: [{ $ref }]` an optional
 * registered schema converts to); the property itself otherwise.
 */
function localRefKeyOf(prop: Node): string | undefined {
  const only = Array.isArray(prop.allOf) && prop.allOf.length === 1 ? prop.allOf[0] : prop;
  return localRefKey((only as Node | undefined)?.$ref);
}

function resolveLocalRef(prop: Node, definitions: SchemaIR["definitions"]): Node {
  const key = localRefKeyOf(prop);
  const target = key === undefined ? undefined : definitions?.[key];
  return target
    ? { ...(target as Node), ...(prop.description ? { description: prop.description } : {}) }
    : prop;
}
