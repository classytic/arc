/**
 * @classytic/arc — fieldRules → Zod Shape Converter
 *
 * Converts Arc's schemaOptions.fieldRules into flat Zod shapes
 * compatible with the MCP SDK's registerTool() inputSchema format.
 *
 * Returns `Record<string, z.ZodType>` (flat shape), NOT z.object().
 * The SDK wraps it internally.
 *
 * @example
 * ```typescript
 * import { fieldRulesToZod } from '@classytic/arc/mcp';
 *
 * const shape = fieldRulesToZod(resource.schemaOptions.fieldRules, {
 *   mode: 'create',
 *   hiddenFields: resource.schemaOptions.hiddenFields,
 * });
 * // shape = { name: z.string(), price: z.number() }
 * ```
 */

import { z } from "zod";
import { pathTouchesBlocked } from "../../core/fieldRulePredicates.js";
import { compilePattern, jsonSchemaNodeToZod } from "../../core/schemaIRZod.js";

// ============================================================================
// Types
// ============================================================================

export interface FieldRulesToZodOptions {
  /** create: required enforced. update: all optional. list: filters + pagination. */
  mode?: "create" | "update" | "list";
  /** Fields hidden from all schemas */
  hiddenFields?: string[];
  /** Fields excluded from create/update schemas */
  readonlyFields?: string[];
  /** Extra fields to hide (e.g., from McpResourceConfig.hideFields) */
  extraHideFields?: string[];
  /** Filterable fields — only used in list mode */
  filterableFields?: readonly string[];
  /** Allowed filter operators — generates `field[op]` entries in list mode (e.g., price[gt], price[lte]) */
  allowedOperators?: readonly string[];
  /**
   * The resource's page-size cap, for the `limit` field's `max` AND its description.
   *
   * Defaults to 100 only when the resource states nothing. Hardcoding 100 here made
   * MCP a FOURTH independent cap: a resource configured for 1000 exposed a tool that
   * rejected `limit: 500` outright and told the agent "max 100" — so the model was
   * misinformed about the ceiling, not merely limited by it.
   */
  maxLimit?: number;
}

/** Single field rule entry from Arc's schemaOptions.fieldRules */
export interface FieldRuleEntry {
  type?: string;
  /** Element JSON Schema of a `type: "array"` field. */
  items?: Record<string, unknown>;
  required?: boolean;
  systemManaged?: boolean;
  readonly?: boolean;
  hidden?: boolean;
  immutable?: boolean;
  immutableAfterCreate?: boolean;
  optional?: boolean;
  minLength?: number;
  maxLength?: number;
  min?: number;
  max?: number;
  enum?: string[];
  pattern?: string;
  description?: string;
  [key: string]: unknown;
}

// ============================================================================
// Shared field-shape building blocks
// ============================================================================

/**
 * Projection (`select`) field — reused by the list shape AND the single-entity
 * `get` shape. The controller honors `select` on `getById` identically to list
 * (both flow through `QueryResolver.resolve`), so exposing it on `get` gives an
 * MCP agent the same field-projection it already has on list.
 */
export const PROJECTION_FIELD: z.ZodType = z
  .string()
  .optional()
  .describe(
    "Comma-separated field list to project (e.g. 'name,price'). Prefix with '-' to exclude (e.g. '-description').",
  );

// ============================================================================
// Static pagination fields (shared across all list schemas)
// ============================================================================

/** Default page cap, used only when the resource declares none. */
const DEFAULT_MCP_MAX_LIMIT = 100;

/** `limit` is per-resource — see `maxLimit` on the options. */
const limitField = (maxLimit: number): z.ZodType =>
  z.number().int().min(1).max(maxLimit).optional().describe(`Items per page (max ${maxLimit})`);

const PAGINATION_SHAPE: Record<string, z.ZodType> = {
  page: z
    .number()
    .int()
    .min(1)
    .optional()
    .describe("Page number (1-based). Ignored when `cursor` is set."),
  cursor: z
    .string()
    .optional()
    .describe(
      "Opaque keyset cursor from a previous page's `next`. Pass it to fetch the following page; when set, `page` is ignored (cursor/keyset pagination — stable under concurrent inserts).",
    ),
  sort: z.string().optional().describe("Sort field, prefix with - for descending"),
  search: z.string().optional().describe("Full-text search query"),
  select: PROJECTION_FIELD,
  populate: z
    .string()
    .optional()
    .describe(
      "Comma-separated relation paths to hydrate (e.g. 'supplier,category'). Follows Mongoose populate syntax when the adapter is MongoKit.",
    ),
};

// ============================================================================
// Main
// ============================================================================

/**
 * Convert Arc fieldRules to a flat Zod shape.
 *
 * @returns Flat shape `Record<string, z.ZodType>` — pass directly to defineTool() or registerTool()
 */
export function fieldRulesToZod(
  fieldRules: Record<string, FieldRuleEntry> | undefined,
  options: FieldRulesToZodOptions = {},
): Record<string, z.ZodType> {
  const { mode = "create" } = options;

  if (mode === "list") {
    return buildListShape(fieldRules, options);
  }

  if (!fieldRules) return {};

  const refused = bodyFieldsNotOffered(fieldRules, mode, options);
  const shape: Record<string, z.ZodType> = {};

  for (const [name, rule] of Object.entries(fieldRules)) {
    if (refused.has(name)) continue;

    if (mode === "update") {
      shape[name] = buildFieldSchema(rule, name).optional();
    } else {
      const field = buildFieldSchema(rule, name, true);
      const isRequired = (rule.required === true && !rule.optional) || rule.default !== undefined;
      shape[name] = isRequired ? field : field.optional();
    }
  }

  return shape;
}

/**
 * Fields a create / update tool never offers: hidden from the caller, or stripped from the body by
 * `BodySanitizer` (`systemManaged`, `readonly`, and on update `immutable` / `immutableAfterCreate`).
 */
export function bodyFieldsNotOffered(
  fieldRules: Record<string, FieldRuleEntry> | undefined,
  mode: "create" | "update",
  options: Pick<FieldRulesToZodOptions, "hiddenFields" | "readonlyFields" | "extraHideFields">,
): Set<string> {
  const refused = new Set([
    ...(options.hiddenFields ?? []),
    ...(options.extraHideFields ?? []),
    ...(options.readonlyFields ?? []),
  ]);
  for (const [name, rule] of Object.entries(fieldRules ?? {})) {
    const immutable = mode === "update" && (rule.immutable || rule.immutableAfterCreate);
    if (rule.hidden || rule.systemManaged || rule.readonly || immutable) refused.add(name);
  }
  return refused;
}

// ============================================================================
// Internal
// ============================================================================

/**
 * Build the Zod type for one field rule. `applyDefault` only for a create body: a default on an
 * update would overwrite the stored value, and on a filter it would narrow the list.
 */
function buildFieldSchema(rule: FieldRuleEntry, name: string, applyDefault = false): z.ZodType {
  let schema: z.ZodType;
  if (rule.type === "array") {
    schema = z.array(arrayElement(rule, name));
  } else if (rule.enum?.length) {
    schema = z.enum(rule.enum as [string, ...string[]]);
  } else if (rule.type === "number" || rule.type === "integer") {
    let n: z.ZodNumber | z.ZodNumberFormat = rule.type === "integer" ? z.int() : z.number();
    if (rule.min != null) n = n.min(rule.min);
    if (rule.max != null) n = n.max(rule.max);
    schema = n;
  } else if (rule.type === "string" || rule.type === undefined) {
    let s = z.string();
    if (rule.minLength != null) s = s.min(rule.minLength);
    if (rule.maxLength != null) s = s.max(rule.maxLength);
    if (rule.pattern) s = s.regex(compilePattern(rule.pattern, name));
    schema = s;
  } else {
    schema = typeToZod(rule.type);
  }
  if (applyDefault && rule.default !== undefined) schema = schema.default(rule.default as never);
  return rule.description ? schema.describe(rule.description) : schema;
}

/**
 * What each element of an array field must be: the rule's `items`, narrowed by its value
 * constraints (`enum`, `pattern`, `min`…), which on a list describe an element, as in repo-core.
 */
function arrayElement(rule: FieldRuleEntry, name: string): z.ZodType {
  const constraints = {
    enum: rule.enum,
    pattern: rule.pattern,
    minLength: rule.minLength,
    maxLength: rule.maxLength,
    minimum: rule.min,
    maximum: rule.max,
  };
  const declared = Object.fromEntries(Object.entries(constraints).filter(([, v]) => v != null));
  return jsonSchemaNodeToZod(
    { ...declared, ...rule.items },
    { path: `${name}[]`, applyDefault: false },
  );
}

/** Map an Arc field type with no constraints of its own to its base Zod type. */
function typeToZod(type: string | undefined): z.ZodType {
  switch (type) {
    case "string":
      return z.string();
    case "number":
      return z.number();
    case "integer":
      return z.int();
    case "boolean":
      return z.boolean();
    case "date":
      return z.string().describe("ISO 8601 date string");
    case "object":
      return z.record(z.string(), z.any());
    default:
      return z.string();
  }
}

/** Operators that apply to numeric/date fields */
const COMPARISON_OPS = new Set(["gt", "gte", "lt", "lte"]);
/** Map operator to a human-readable description suffix */
function opDescription(op: string, fieldName: string): string {
  switch (op) {
    case "gt":
      return `${fieldName} greater than`;
    case "gte":
      return `${fieldName} greater than or equal`;
    case "lt":
      return `${fieldName} less than`;
    case "lte":
      return `${fieldName} less than or equal`;
    case "ne":
      return `${fieldName} not equal to`;
    case "in":
      return `${fieldName} in comma-separated list`;
    case "nin":
      return `${fieldName} not in comma-separated list`;
    case "exists":
      return `${fieldName} exists (true/false)`;
    default:
      return `${fieldName} ${op}`;
  }
}

/** Build list/query shape with filterable fields, operators, and pagination */
function buildListShape(
  fieldRules: Record<string, FieldRuleEntry> | undefined,
  options: FieldRulesToZodOptions,
): Record<string, z.ZodType> {
  const {
    filterableFields = [],
    hiddenFields = [],
    extraHideFields = [],
    allowedOperators,
    maxLimit = DEFAULT_MCP_MAX_LIMIT,
  } = options;
  // Respect rule-level exclusions the same way create/update modes do, or a tenant key or an
  // internal field listed in `filterableFields` would reach the agent-facing schema.
  const blocked = new Set([...hiddenFields, ...extraHideFields]);
  for (const [name, rule] of Object.entries(fieldRules ?? {})) {
    if (rule.hidden || rule.systemManaged) blocked.add(name);
  }

  // Start with pagination fields
  const shape: Record<string, z.ZodType> = {
    ...PAGINATION_SHAPE,
    limit: limitField(maxLimit),
  };

  // Resource-dispatch verbs (REST parity with `?_count=true` etc. — same
  // list route, same permission gate + row filters + tenant scoping; the
  // controller dispatches to repo.count()/exists()/distinct() and fetches
  // ZERO documents). Leading-underscore keys survive expandOperatorKeys
  // by construction (`lastIndexOf('_') > 0` guard).
  shape._count = z
    .boolean()
    .optional()
    .describe(
      "Return only { count } of records matching the filters — no documents fetched. Cheapest way to answer 'how many'.",
    );
  shape._exists = z
    .boolean()
    .optional()
    .describe("Return only whether ANY record matches the filters (boolean existence check).");
  shape._distinct = z
    .string()
    .optional()
    .describe("Return the distinct values of this field across records matching the filters.");

  if (!fieldRules) return shape;

  for (const name of filterableFields) {
    // A blocked parent blocks the filter on its child: `secret` covers `secret.value`.
    if (pathTouchesBlocked(name, blocked)) continue;
    const rule = fieldRules[name];
    if (!rule) continue;

    // Exact-match field (always present)
    const filterField = buildFieldSchema(rule, name);
    shape[name] = filterField.optional();

    // Operator-suffixed fields: field[gt], field[lte], etc.
    if (allowedOperators?.length) {
      const isNumericOrDate =
        rule.type === "number" || rule.type === "integer" || rule.type === "date";

      for (const op of allowedOperators) {
        // Skip comparison ops for non-numeric fields (string[gt] is meaningless)
        if (COMPARISON_OPS.has(op) && !isNumericOrDate) continue;
        // Skip 'eq' — exact match is already the base field
        if (op === "eq") continue;
        // exists is always boolean
        if (op === "exists") {
          shape[`${name}_${op}`] = z.boolean().optional().describe(opDescription(op, name));
          continue;
        }
        // in/nin accept comma-separated strings
        if (op === "in" || op === "nin") {
          shape[`${name}_${op}`] = z.string().optional().describe(opDescription(op, name));
          continue;
        }
        // Comparison ops use the same type as the field
        shape[`${name}_${op}`] = filterField.optional().describe(opDescription(op, name));
      }
    }
  }

  return shape;
}
