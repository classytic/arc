/**
 * Declared recipe parameters: a closed JSON Schema subset a recipe states, the service enforces
 * strictly, and `introspect()` publishes so a generic UI can render the form.
 *
 * The subset is deliberately small (flat object of scalars and scalar arrays, no `pattern`, no
 * `default`): every keyword here is one the validator below enforces, so a declared constraint is
 * never decorative. Pinned by `tests/cleanup/declared-parameters.test.ts`.
 */

import { CleanupErrors } from "./errors.js";

interface CleanupParameterAnnotations {
  /** Form label. */
  readonly title?: string;
  /** Help text under the field. */
  readonly description?: string;
}

export interface CleanupStringParameter extends CleanupParameterAnnotations {
  readonly type: "string";
  readonly minLength?: number;
  readonly maxLength?: number;
  readonly enum?: readonly string[];
  /** `date-time` requires an explicit offset (`Z` or `±hh:mm`); `date` is `YYYY-MM-DD`. */
  readonly format?: "date" | "date-time";
}

export interface CleanupNumberParameter extends CleanupParameterAnnotations {
  readonly type: "number" | "integer";
  readonly minimum?: number;
  readonly maximum?: number;
  readonly enum?: readonly number[];
}

export interface CleanupBooleanParameter extends CleanupParameterAnnotations {
  readonly type: "boolean";
}

export interface CleanupArrayParameter extends CleanupParameterAnnotations {
  readonly type: "array";
  readonly items: CleanupStringParameter | CleanupNumberParameter;
  readonly minItems?: number;
  readonly maxItems?: number;
  readonly uniqueItems?: boolean;
}

export type CleanupParameter =
  | CleanupStringParameter
  | CleanupNumberParameter
  | CleanupBooleanParameter
  | CleanupArrayParameter;

/** A recipe's parameter declaration. Always a closed object: an undeclared key is refused. */
export interface CleanupParameterSchema {
  readonly type: "object";
  readonly properties: Readonly<Record<string, CleanupParameter>>;
  readonly required?: readonly string[];
  readonly additionalProperties: false;
}

/** One reason a parameter value was refused; `parameter` is the key (with `[i]` for an item). */
export interface CleanupParameterIssue {
  readonly parameter: string;
  readonly message: string;
}

/** The schema of a recipe that declares nothing: only `{}` is accepted. */
export const NO_CLEANUP_PARAMETERS: CleanupParameterSchema = Object.freeze({
  type: "object",
  properties: Object.freeze({}),
  additionalProperties: false,
});

const ANNOTATIONS = ["type", "title", "description"];
const ALLOWED_KEYWORDS: Record<CleanupParameter["type"], readonly string[]> = {
  string: [...ANNOTATIONS, "minLength", "maxLength", "enum", "format"],
  number: [...ANNOTATIONS, "minimum", "maximum", "enum"],
  integer: [...ANNOTATIONS, "minimum", "maximum", "enum"],
  boolean: ANNOTATIONS,
  array: [...ANNOTATIONS, "items", "minItems", "maxItems", "uniqueItems"],
};
const SCHEMA_KEYWORDS = ["type", "properties", "required", "additionalProperties"];

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function propertyProblem(name: string, prop: unknown, inArray: boolean): string | undefined {
  if (!isPlainObject(prop)) return `'${name}' is not a schema object`;
  const type = prop.type as CleanupParameter["type"];
  const allowed = ALLOWED_KEYWORDS[type];
  if (!allowed) return `'${name}' has unsupported type '${String(prop.type)}'`;
  if (inArray && (type === "array" || type === "boolean")) {
    return `'${name}' array items must be string, number or integer`;
  }
  const unknown = Object.keys(prop).filter((k) => !allowed.includes(k));
  if (unknown.length > 0) {
    return `'${name}' uses keyword(s) the validator does not enforce: ${unknown.join(", ")}`;
  }
  if (prop.enum !== undefined && (!Array.isArray(prop.enum) || prop.enum.length === 0)) {
    return `'${name}' enum must be a non-empty array`;
  }
  if (prop.format !== undefined && prop.format !== "date" && prop.format !== "date-time") {
    return `'${name}' format must be 'date' or 'date-time'`;
  }
  for (const [lo, hi] of [
    ["minLength", "maxLength"],
    ["minimum", "maximum"],
    ["minItems", "maxItems"],
  ] as const) {
    const a = prop[lo];
    const b = prop[hi];
    if (a !== undefined && typeof a !== "number") return `'${name}' ${lo} must be a number`;
    if (b !== undefined && typeof b !== "number") return `'${name}' ${hi} must be a number`;
    if (typeof a === "number" && typeof b === "number" && a > b) {
      return `'${name}' ${lo} exceeds ${hi}`;
    }
  }
  if (type === "array") return propertyProblem(`${name}[]`, prop.items, true);
  return undefined;
}

/**
 * Boot-time check of a declaration. Throws `CLEANUP_INVALID_PARAMETER_SCHEMA` naming the recipe,
 * so a keyword the validator would silently ignore can never ship.
 */
export function assertCleanupParameterSchema(recipeId: string, schema: unknown): void {
  const fail = (detail: string): never => {
    throw CleanupErrors.invalidParameterSchema(recipeId, detail);
  };
  if (!isPlainObject(schema)) fail("parameters must be an object schema");
  const s = schema as Record<string, unknown>;
  if (s.type !== "object") fail("parameters.type must be 'object'");
  if (s.additionalProperties !== false) fail("parameters.additionalProperties must be false");
  const unknown = Object.keys(s).filter((k) => !SCHEMA_KEYWORDS.includes(k));
  if (unknown.length > 0) fail(`unsupported keyword(s): ${unknown.join(", ")}`);
  if (!isPlainObject(s.properties)) fail("parameters.properties must be an object");
  const properties = s.properties as Record<string, unknown>;
  for (const [name, prop] of Object.entries(properties)) {
    const problem = propertyProblem(name, prop, false);
    if (problem) fail(problem);
  }
  if (s.required !== undefined) {
    if (!Array.isArray(s.required)) fail("parameters.required must be an array");
    for (const name of s.required as unknown[]) {
      if (typeof name !== "string" || !(name in properties)) {
        fail(`required names an undeclared parameter '${String(name)}'`);
      }
    }
  }
}

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const DATE_TIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?(Z|[+-]\d{2}:\d{2})$/;

function isCalendarDate(value: string): boolean {
  const m = DATE_RE.exec(value);
  if (!m) return false;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return d.toISOString().slice(0, 10) === value;
}

function scalarIssue(prop: CleanupStringParameter | CleanupNumberParameter, value: unknown) {
  if (prop.type === "string") {
    if (typeof value !== "string") return "must be a string";
    if (prop.minLength !== undefined && value.length < prop.minLength) {
      return `must be at least ${prop.minLength} characters`;
    }
    if (prop.maxLength !== undefined && value.length > prop.maxLength) {
      return `must be at most ${prop.maxLength} characters`;
    }
    if (prop.format === "date" && !isCalendarDate(value)) return "must be a date (YYYY-MM-DD)";
    if (
      prop.format === "date-time" &&
      (!DATE_TIME_RE.test(value) || !Number.isFinite(Date.parse(value)))
    ) {
      return "must be an ISO 8601 date-time with an offset";
    }
    if (prop.enum && !prop.enum.includes(value)) return `must be one of ${prop.enum.join(", ")}`;
    return undefined;
  }
  if (typeof value !== "number" || !Number.isFinite(value)) return "must be a finite number";
  if (prop.type === "integer" && !Number.isInteger(value)) return "must be an integer";
  if (prop.minimum !== undefined && value < prop.minimum) return `must be >= ${prop.minimum}`;
  if (prop.maximum !== undefined && value > prop.maximum) return `must be <= ${prop.maximum}`;
  if (prop.enum && !prop.enum.includes(value)) return `must be one of ${prop.enum.join(", ")}`;
  return undefined;
}

/** Every reason `value` does not satisfy `schema`; empty when it does. Never coerces. */
export function validateCleanupParameters(
  schema: CleanupParameterSchema,
  value: unknown,
): CleanupParameterIssue[] {
  if (!isPlainObject(value)) return [{ parameter: "", message: "parameters must be an object" }];
  const issues: CleanupParameterIssue[] = [];
  for (const name of schema.required ?? []) {
    if (!Object.hasOwn(value, name)) issues.push({ parameter: name, message: "is required" });
  }
  for (const [name, v] of Object.entries(value)) {
    const prop = Object.hasOwn(schema.properties, name) ? schema.properties[name] : undefined;
    if (!prop) {
      issues.push({ parameter: name, message: "is not a declared parameter of this recipe" });
      continue;
    }
    if (prop.type === "boolean") {
      if (typeof v !== "boolean") issues.push({ parameter: name, message: "must be a boolean" });
      continue;
    }
    if (prop.type !== "array") {
      const problem = scalarIssue(prop, v);
      if (problem) issues.push({ parameter: name, message: problem });
      continue;
    }
    if (!Array.isArray(v)) {
      issues.push({ parameter: name, message: "must be an array" });
      continue;
    }
    if (prop.minItems !== undefined && v.length < prop.minItems) {
      issues.push({ parameter: name, message: `must have at least ${prop.minItems} items` });
    }
    if (prop.maxItems !== undefined && v.length > prop.maxItems) {
      issues.push({ parameter: name, message: `must have at most ${prop.maxItems} items` });
    }
    if (prop.uniqueItems && new Set(v).size !== v.length) {
      issues.push({ parameter: name, message: "must not repeat an item" });
    }
    v.forEach((item, i) => {
      const problem = scalarIssue(prop.items, item);
      if (problem) issues.push({ parameter: `${name}[${i}]`, message: problem });
    });
  }
  return issues;
}
