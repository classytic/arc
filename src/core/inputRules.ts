/**
 * Every rule a request slot states runs, whichever surface the call comes in on.
 *
 * AJV validates the JSON Schema a zod slot converts to, and JSON Schema has no word for a trim, a
 * refinement or a transform: such a rule would be dropped without a sound. A slot that states one
 * ({@link statesCodeRule}) is checked with the zod schema itself. The check never replaces the
 * input: a parsed default would land in a PATCH the caller did not send it in. `routeInput` and
 * `parse: true` do replace it, and register here ({@link markParser}) so HTTP does not run their
 * slot twice and MCP, which has no preHandlers, runs the same parse.
 *
 * Zod stays an optional peer: nothing here imports it at runtime. See wiki/schema-pipeline.md.
 */

import type { RouteHandlerMethod } from "fastify";
import { bodyAsSent, keepTenantFields } from "../permissions/tenantPreparation.js";
import { ValidationError } from "../utils/errors.js";
import { compileZodSchema } from "../utils/schemaConverter.js";
import { normalizeSchemaIR } from "./schemaIR.js";

/** One zod issue as the parse saw it (`params` is what a refinement's `ctx.addIssue` attached). */
export interface RouteInputIssue {
  readonly path: ReadonlyArray<PropertyKey>;
  readonly message: string;
  readonly code?: string;
  readonly params?: unknown;
}

export type MapIssues = (issues: readonly RouteInputIssue[]) => Error | undefined;

interface ParseResult {
  success: boolean;
  data?: unknown;
  error?: { issues: ReadonlyArray<RouteInputIssue> };
}

export interface Parseable {
  safeParse(value: unknown): ParseResult;
  safeParseAsync?(value: unknown): Promise<ParseResult>;
}

export function isParseable(schema: unknown): schema is Parseable {
  return (
    typeof schema === "object" &&
    schema !== null &&
    typeof (schema as { safeParse?: unknown }).safeParse === "function"
  );
}

const compiledSchemas = new WeakMap<Parseable, Parseable>();

/** The schema's AOT-compiled copy (`z.compile`, see bench/zod-compile.mjs), made on its first parse. */
function compiledOf(schema: Parseable): Parseable {
  const cached = compiledSchemas.get(schema);
  if (cached) return cached;
  const compiled = compileZodSchema(schema);
  if (compiled === undefined) return schema;
  compiledSchemas.set(schema, compiled);
  return compiled;
}

/** A schema with an async refinement throws from `safeParse`; it is parsed again, awaited. */
async function safeParse(schema: Parseable, value: unknown): Promise<ParseResult> {
  try {
    return compiledOf(schema).safeParse(value);
  } catch (err) {
    if (typeof schema.safeParseAsync !== "function") throw err;
    return schema.safeParseAsync(value);
  }
}

/** Parse `value` with `schema`; zod issues become one `ValidationError` (400, `details[]`). */
export async function parseOrThrow(
  schema: Parseable,
  value: unknown,
  mapIssues?: MapIssues,
): Promise<unknown> {
  const result = await safeParse(schema, value);
  if (result.success) return result.data;
  const issues = result.error?.issues ?? [];
  const mapped = mapIssues?.(issues);
  if (mapped) throw mapped;
  throw new ValidationError(
    "Validation failed",
    issues.map((issue) => ({
      field: issue.path.map(String).join("."),
      message: issue.message,
    })),
  );
}

/** {@link parseOrThrow} on what the caller sent; the tenant fields arc wrote stay on the output. */
export async function parseBodyAsSent(
  schema: Parseable,
  body: unknown,
  mapIssues?: MapIssues,
): Promise<unknown> {
  return keepTenantFields(body, await parseOrThrow(schema, bodyAsSent(body), mapIssues));
}

// ============================================================================
// Which schemas state a rule AJV cannot run
// ============================================================================

const codeRules = new WeakMap<object, boolean>();

/** The def slots that hold child schemas: one, a list, or a record of them. */
const CHILD_SLOTS = [
  "shape",
  "element",
  "items",
  "rest",
  "innerType",
  "in",
  "out",
  "left",
  "right",
  "keyType",
  "valueType",
  "catchall",
  "options",
] as const;

function defOf(node: unknown): Record<string, unknown> | undefined {
  if (typeof node !== "object" || node === null) return undefined;
  const def = (node as { _zod?: { def?: unknown } })._zod?.def;
  return typeof def === "object" && def !== null ? (def as Record<string, unknown>) : undefined;
}

/** A check with no JSON Schema form: a refinement, an `overwrite` (trim, case), a format known only in code. */
function isCodeCheck(def: Record<string, unknown> | undefined): boolean {
  if (!def) return false;
  if (def.check === "custom" || def.check === "overwrite") return true;
  return def.check === "string_format" && def.pattern === undefined;
}

function walk(node: unknown, seen: Set<object>): boolean {
  const def = defOf(node);
  if (!def || seen.has(node as object)) return false;
  seen.add(node as object);
  if (def.type === "custom" || def.type === "transform" || typeof def.transform === "function")
    return true;
  if (isCodeCheck(def)) return true;
  if (Array.isArray(def.checks) && def.checks.some((check) => isCodeCheck(defOf(check))))
    return true;
  if (def.type === "lazy" && typeof def.getter === "function") return walk(def.getter(), seen);
  return CHILD_SLOTS.some((slot) => {
    const child = def[slot];
    if (typeof child !== "object" || child === null) return false;
    if (defOf(child)) return walk(child, seen);
    return Object.values(child).some((one) => walk(one, seen));
  });
}

/** Does this zod schema state, at any depth, a rule its JSON Schema leaves out? Other values: no. */
export function statesCodeRule(schema: unknown): boolean {
  if (!isParseable(schema)) return false;
  const known = codeRules.get(schema);
  if (known !== undefined) return known;
  const answer = walk(schema, new Set());
  codeRules.set(schema, answer);
  return answer;
}

// ============================================================================
// The rules of one route, write or action
// ============================================================================

const SLOTS = ["params", "querystring", "body"] as const;
type Slot = (typeof SLOTS)[number];

/** The parts of one call, under the names a route schema gives them. An absent part is not judged. */
export type InputParts = { [S in Slot]?: unknown };

/** A handler arc made that REPLACES these slots with their zod output. */
export interface SlotParser {
  readonly slots: { readonly [S in Slot]?: Parseable | undefined };
  readonly mapIssues?: MapIssues | undefined;
}

const parsers = new WeakMap<object, SlotParser>();

/** Register `handler` as arc's own parse of `parser.slots`. */
export function markParser<T extends object>(handler: T, parser: SlotParser): T {
  parsers.set(handler, parser);
  return handler;
}

interface SlotCheck {
  readonly slot: Slot;
  readonly schema: Parseable;
  /** Judge these keys only. */
  readonly only?: readonly string[];
}

export interface InputRules {
  readonly checks: readonly SlotCheck[];
  readonly parsers: readonly SlotParser[];
}

/**
 * What `schemas` states beyond JSON Schema, less what a parser among `handlers` already runs;
 * `undefined` when nothing is left to run. `listQuery`: the slot shares the querystring with the
 * list's own keys (`page`, `sort`, filters), so only the keys it declares are its to judge.
 */
export function inputRulesOf(
  schemas: unknown,
  handlers: unknown,
  { listQuery = false }: { listQuery?: boolean } = {},
): InputRules | undefined {
  const own = (Array.isArray(handlers) ? handlers : []).flatMap((handler) => {
    const parser = typeof handler === "function" ? parsers.get(handler) : undefined;
    return parser ? [parser] : [];
  });
  const declared = typeof schemas === "object" && schemas !== null ? (schemas as InputParts) : {};
  const checks: SlotCheck[] = [];
  for (const slot of SLOTS) {
    const schema = declared[slot];
    if (!isParseable(schema) || !statesCodeRule(schema)) continue;
    if (own.some((parser) => parser.slots[slot] === schema)) continue;
    const only =
      listQuery && slot === "querystring"
        ? Object.keys(normalizeSchemaIR(schema as unknown as Record<string, unknown>).properties)
        : undefined;
    checks.push({ slot, schema, ...(only ? { only } : {}) });
  }
  return checks.length > 0 || own.length > 0 ? { checks, parsers: own } : undefined;
}

function pick(value: unknown, keys: readonly string[]): unknown {
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(Object.entries(value).filter(([key]) => keys.includes(key)));
}

/** A part the call does not have (a multipart body before its parser ran) is left to its own handler. */
async function runChecks(checks: readonly SlotCheck[], parts: InputParts): Promise<void> {
  for (const { slot, schema, only } of checks) {
    const value = parts[slot];
    if (value === undefined || value === null) continue;
    await parseOrThrow(schema, only ? pick(value, only) : value);
  }
}

/** Run every rule on a call that has no preHandlers (MCP): the checks, then the parsers' output in place. */
export async function applyInputRules(rules: InputRules, parts: InputParts): Promise<InputParts> {
  await runChecks(rules.checks, parts);
  const out = { ...parts };
  for (const { slots, mapIssues } of rules.parsers) {
    for (const slot of SLOTS) {
      const schema = slots[slot];
      if (schema && slot in parts) out[slot] = await parseOrThrow(schema, out[slot], mapIssues);
    }
  }
  return out;
}

/**
 * The checks as a preHandler, placed before any custom middleware: the caller is judged on what
 * they sent, without the tenant fields arc wrote. A parser is a preHandler already, so it is not
 * run here.
 */
export function inputRulesPreHandler(rules: InputRules | undefined): RouteHandlerMethod[] {
  if (!rules || rules.checks.length === 0) return [];
  const { checks } = rules;
  return [
    async (request) => {
      await runChecks(checks, {
        params: request.params,
        querystring: request.query,
        body: bodyAsSent(request.body),
      });
    },
  ];
}
