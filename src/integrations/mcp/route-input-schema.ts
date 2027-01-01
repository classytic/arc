/**
 * Custom-route → MCP tool INPUT schema. The route's own schema is the contract:
 * an input the REST route would refuse must be refused on MCP, never stripped.
 *
 * - A Zod schema that is not a plain object (a union of strict arms) is registered
 *   WHOLE — the MCP SDK validates and advertises a Standard Schema as-is. Flattening
 *   it yields `{}`, and the SDK's `z.object({})` then strips every key the caller sent.
 * - A flat schema declaring `additionalProperties: false` registers as `z.strictObject`,
 *   so an unknown key is an input error instead of a silently dropped filter. So
 *   does a route with NO schema: a key it was sent could never reach the handler.
 * - A body union whose every arm is an object with a literal `action` (an action router)
 *   splits into one tool per action (`routeActionArms`); `resourceToTools` builds each.
 * - Any other non-object schema (a JSON Schema `anyOf`, or a Zod union beside `:id`
 *   or a second source) throws at tool build: there is no lossless flat form, so
 *   bridge it with `mcpHandler` or opt out with `mcp: false`.
 */

import { z } from "zod";
import type * as z4 from "zod/v4/core";
import { normalizeSchemaIR, shouldRejectAdditionalProperties } from "../../core/schemaIR.js";
import { jsonSchemaPropertiesToZodShape, schemaIRToZodShape } from "../../core/schemaIRZod.js";
import { toJsonSchema } from "../../utils/schemaConverter.js";
import { definitionsOf, localRefKey } from "../../utils/schemaRefs.js";
import type { ToolInputSchema } from "./types.js";

/** A Zod v4 schema, Classic or Mini (carries the `_zod` marker and the Standard Schema slot). */
export function isZodTypeSchema(value: unknown): value is z4.$ZodType {
  return value !== null && typeof value === "object" && "_zod" in value && "~standard" in value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object";
}

/** The JSON Schema HTTP validates this request slot with (`input` io, as the router converts it). */
function requestJsonSchema(schema: object): Record<string, unknown> | undefined {
  return toJsonSchema(schema, "draft-7", "throw", "input");
}

/** The top-level keys a slot declares; none for a schema that is not one object. */
export function slotKeys(schema: unknown): string[] {
  return isRecord(schema) ? Object.keys(normalizeSchemaIR(schema).properties) : [];
}

/**
 * The input of a create / update tool whose resource declares that body (`customSchemas`): over
 * HTTP the declared body replaces the generated one whole, so it does here. A zod create body that
 * is not one object is registered as it is; `undefined` when nothing usable is declared.
 */
export function buildDeclaredBodySchema(
  op: "create" | "update",
  body: unknown,
  hidden: readonly string[] = [],
): ToolInputSchema | undefined {
  if (!isRecord(body)) return undefined;
  if (!flattensLosslessly(requestJsonSchema(body)))
    return op === "create" && isZodTypeSchema(body) ? body : undefined;
  const ir = normalizeSchemaIR(body);
  const fields = jsonSchemaPropertiesToZodShape(ir.properties, ir.required, {
    path: "",
    applyDefault: op === "create",
    ...(ir.definitions ? { definitions: ir.definitions } : {}),
  });
  for (const field of hidden) delete fields[field];
  const shape = op === "update" ? { id: z.string().describe("Resource ID"), ...fields } : fields;
  return shouldRejectAdditionalProperties(ir) ? z.strictObject(shape) : shape;
}

/** Does this JSON Schema have a single top-level object a flat shape can carry? */
function flattensLosslessly(json: Record<string, unknown> | undefined): boolean {
  if (!json) return true;
  if ("anyOf" in json || "oneOf" in json || "allOf" in json) return false;
  return json.type === "object" || "properties" in json;
}

export function buildRouteInputSchema(
  route: { readonly method: string; readonly path: string; readonly schema?: unknown },
  hasId: boolean,
): ToolInputSchema {
  const routeSchema = isRecord(route.schema) ? route.schema : undefined;
  // Body first: it is the primary input channel, and wins a same-name clash below.
  const sources = [routeSchema?.body, routeSchema?.querystring].filter(isRecord);

  const whole: z4.$ZodType[] = [];
  let unflattenable = 0;
  for (const source of sources) {
    if (flattensLosslessly(requestJsonSchema(source))) continue;
    unflattenable++;
    if (isZodTypeSchema(source)) whole.push(source);
  }
  const [only] = whole;
  if (unflattenable > 0) {
    if (only && sources.length === 1 && !hasId) return only;
    // A boot-time authoring error (like a missing action gate), never a wire error.
    throw new Error(
      `[Arc/MCP] Route '${route.method} ${route.path}': a non-object input schema (union) is bridged ` +
        "only as an action router (a body union whose every arm is an object with a literal `action`, " +
        "one tool per action) or as a Zod schema that is the route's sole input with no ':id' — " +
        "anything else loses validation. Discriminate the body on a literal `action`, declare " +
        "`mcpHandler` for this route, or set `mcp: false`.",
    );
  }

  const shape: Record<string, z.ZodType> = {};
  if (hasId) shape.id = z.string().describe("Resource ID");
  // No declared input: anything sent would be stripped unseen, so refuse it instead.
  let strict = sources.length === 0;
  for (const source of sources) {
    // Strictness as HTTP sees it: arc's AJV runs `removeAdditional: false`, so this rejects there.
    if (requestJsonSchema(source)?.additionalProperties === false) strict = true;
    const ir = normalizeSchemaIR(source);
    for (const [key, val] of Object.entries(schemaIRToZodShape(ir))) {
      if (!(key in shape)) shape[key] = val;
    }
  }
  return strict ? z.strictObject(shape) : shape;
}

/** One arm of an action router: the action it names and its body as a flat object schema, `action` removed. */
export interface RouteActionArm {
  readonly action: string;
  readonly description?: string;
  /** JSON Schema object (the arm's properties without `action`, plus the body's definitions). */
  readonly body: Record<string, unknown>;
}

/**
 * The arms of an action-router body: a union (`oneOf` / `anyOf`) whose every arm is an object with a
 * literal string `action`, each named once. `undefined` for any other body, which stays one tool.
 */
export function routeActionArms(route: {
  readonly schema?: unknown;
}): RouteActionArm[] | undefined {
  const body = isRecord(route.schema) ? route.schema.body : undefined;
  if (!isRecord(body)) return undefined;
  const json = requestJsonSchema(body);
  const union = json?.oneOf ?? json?.anyOf;
  if (!json || !Array.isArray(union) || union.length === 0) return undefined;
  const definitions = definitionsOf(json);
  const resolve = (node: unknown): Record<string, unknown> | undefined => {
    if (!isRecord(node)) return undefined;
    const key = localRefKey(node.$ref);
    const target = key === undefined ? node : definitions?.[key];
    return isRecord(target) ? target : undefined;
  };

  const arms: RouteActionArm[] = [];
  for (const declared of union) {
    const arm = resolve(declared);
    const properties = isRecord(arm?.properties) ? arm.properties : undefined;
    const action = literalString(resolve(properties?.action));
    if (!arm || !properties || action === undefined) return undefined;
    if (arms.some((a) => a.action === action)) return undefined;
    const { action: _action, ...rest } = properties;
    const required = Array.isArray(arm.required) ? arm.required.filter((r) => r !== "action") : [];
    arms.push({
      action,
      ...(typeof arm.description === "string" ? { description: arm.description } : {}),
      body: {
        ...arm,
        type: "object",
        properties: rest,
        required,
        ...(definitions ? { definitions } : {}),
      },
    });
  }
  return arms;
}

/** `{ const: "x" }` or `{ enum: ["x"] }` → `"x"`; anything else is not one literal string. */
function literalString(node: Record<string, unknown> | undefined): string | undefined {
  if (!node) return undefined;
  if (typeof node.const === "string") return node.const;
  const values = node.enum;
  return Array.isArray(values) && values.length === 1 && typeof values[0] === "string"
    ? values[0]
    : undefined;
}

/**
 * The field shape a tool advertises — the flat record itself, or a whole object
 * schema's `.shape`. `undefined` for a union, which has no single shape.
 */
export function toolInputShape(
  schema: ToolInputSchema | undefined,
): Record<string, z4.$ZodType> | undefined {
  if (schema === undefined) return undefined;
  if (!isZodTypeSchema(schema)) return schema;
  const def = schema._zod.def;
  return def.type === "object" ? (def as z4.$ZodObjectDef).shape : undefined;
}
