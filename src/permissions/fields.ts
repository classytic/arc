/**
 * Field-Level Permissions
 *
 * Control field visibility and writability per role.
 * Integrated into the response path (read) and sanitization path (write).
 *
 * @example
 * ```typescript
 * import { fields, defineResource } from '@classytic/arc';
 *
 * const userResource = defineResource({
 *   name: 'user',
 *   adapter: userAdapter,
 *   fields: {
 *     salary: fields.visibleTo(['admin', 'hr']),
 *     internalNotes: fields.writableBy(['admin']),
 *     email: fields.redactFor(['viewer']),
 *     password: fields.hidden(),
 *   },
 * });
 * ```
 */

import { bootError } from "../utils/bootError.js";

/** Type guard for Mongoose-like documents with toObject() */
function isMongooseDoc(obj: unknown): obj is { toObject(): Record<string, unknown> } {
  return (
    !!obj &&
    typeof obj === "object" &&
    "toObject" in obj &&
    typeof (obj as Record<string, unknown>).toObject === "function"
  );
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type FieldPermissionType = "hidden" | "visibleTo" | "writableBy" | "redactFor";

export interface FieldPermission {
  readonly _type: FieldPermissionType;
  readonly roles?: readonly string[];
  readonly redactValue?: unknown;
  /** The value is not in the schema (a virtual, one a controller adds): the boot check does not look for it. */
  readonly computed?: true;
}

export type FieldPermissionMap = Record<string, FieldPermission>;

// ---------------------------------------------------------------------------
// Field Permission Helpers
// ---------------------------------------------------------------------------

export const fields = {
  /**
   * Field is never included in responses. Not writable via API.
   *
   * @example
   * ```typescript
   * fields: { password: fields.hidden() }
   * ```
   */
  hidden(): FieldPermission {
    return { _type: "hidden" };
  },

  /**
   * Field is only visible to users with specified roles.
   * Other users don't see the field at all. Writes are not restricted (a
   * public form can submit a field only staff read); for a server-computed
   * value use fieldRules `systemManaged`.
   *
   * @example
   * ```typescript
   * fields: { salary: fields.visibleTo(['admin', 'hr']) }
   * ```
   */
  visibleTo(roles: readonly string[]): FieldPermission {
    return { _type: "visibleTo", roles };
  },

  /**
   * Field is only writable by users with specified roles.
   * All users can still read the field. A write that carries it from anyone else is a 403;
   * `onFieldWriteDenied: 'strip'` drops the field instead.
   *
   * @example
   * ```typescript
   * fields: { role: fields.writableBy(['admin']) }
   * ```
   */
  writableBy(roles: readonly string[]): FieldPermission {
    return { _type: "writableBy", roles };
  },

  /**
   * Field is redacted (replaced with a placeholder) for specified roles.
   * Other users see the real value.
   *
   * @param roles - Roles that see the redacted value
   * @param redactValue - Replacement value (default: '***')
   *
   * @example
   * ```typescript
   * fields: {
   *   email: fields.redactFor(['viewer']),
   *   ssn: fields.redactFor(['basic'], '***-**-****'),
   * }
   * ```
   */
  redactFor(roles: readonly string[], redactValue: unknown = "***"): FieldPermission {
    return { _type: "redactFor", roles, redactValue };
  },
};

// ---------------------------------------------------------------------------
// Application Functions
// ---------------------------------------------------------------------------

/**
 * Field permissions implied by `schemaOptions.fieldRules[x].hidden === true`.
 *
 * `hidden` is documented — in `fieldRulePredicates.ts` and in arc's own adapter
 * tests ("must never appear in API", "never surfaced") — as meaning the field is
 * not readable AT ALL. Every read surface honoured that except the one that
 * matters most: the response body. `select=`, `_distinct` and aggregations were
 * gated while a plain `GET /:id` returned the value, so a resource declaring
 * `fieldRules: { secret: { hidden: true } }` shipped the secret in every payload
 * and nothing said so.
 *
 * Deriving a `hidden()` PERMISSION here routes it through the single existing
 * response stripper rather than adding a second one — two strippers is how the
 * two halves drift apart again.
 *
 * An explicit `fields` entry WINS: it is the more specific statement about
 * visibility, and silently overriding an operator's `visibleTo([...])` with a
 * broad query-surface flag would be the general defeating the specific.
 */
export function deriveHiddenFieldPermissions(
  schemaOptions: unknown,
  explicit: FieldPermissionMap | undefined,
  storeHidden: readonly string[] = [],
): FieldPermissionMap | undefined {
  const rules = (
    schemaOptions as { fieldRules?: Record<string, { hidden?: boolean } | undefined> } | undefined
  )?.fieldRules;

  const derived: FieldPermissionMap = {};
  let any = false;
  // Paths the data layer omits from a default read (mongoose `select: false`): a document a write
  // returns still carries them, so the response must not.
  for (const name of storeHidden) {
    derived[name] = { _type: "hidden" };
    any = true;
  }
  for (const [name, rule] of Object.entries(rules ?? {})) {
    if (rule?.hidden !== true) continue;
    derived[name] = { _type: "hidden" };
    any = true;
  }
  if (!any) return explicit;
  return { ...derived, ...(explicit ?? {}) };
}

/**
 * Paths the resource's data layer omits from a default read, from the adapter's optional
 * `hiddenFieldPaths()` (mongokit: every `select: false` path). Empty when the adapter has none.
 */
export function adapterHiddenFieldPaths(adapter: unknown): readonly string[] {
  const probe = adapter as { hiddenFieldPaths?: unknown } | null | undefined;
  if (typeof probe?.hiddenFieldPaths !== "function") return [];
  const paths: unknown = probe.hiddenFieldPaths();
  return Array.isArray(paths) ? paths.filter((p): p is string => typeof p === "string") : [];
}

/**
 * The map a resource's responses and writes enforce: its declared `fields`, plus `hidden()` for
 * each `fieldRules` hidden field and each store-hidden path. Test:
 * `tests/core/store-hidden-field-response.test.ts`.
 */
export function responseFieldsOf(resource: {
  readonly fields?: FieldPermissionMap | undefined;
  readonly schemaOptions?: unknown;
  readonly adapter?: unknown;
}): FieldPermissionMap | undefined {
  return deriveHiddenFieldPermissions(
    resource.schemaOptions,
    resource.fields,
    adapterHiddenFieldPaths(resource.adapter),
  );
}

/**
 * Change the leaf of a dotted path in `obj` without mutating what it shares: every object on the path is copied, and
 * an array on the path has the rest of the path applied to each element. A path that is absent changes nothing.
 */
function atPath(
  obj: Record<string, unknown>,
  segments: readonly string[],
  change: (parent: Record<string, unknown>, leaf: string) => void,
): Record<string, unknown> {
  const [head, ...rest] = segments;
  if (head === undefined || !Object.hasOwn(obj, head)) return obj;
  const copy = { ...obj };
  if (rest.length === 0) {
    change(copy, head);
    return copy;
  }
  const descend = (value: unknown): unknown =>
    value !== null && typeof value === "object" && !Array.isArray(value)
      ? atPath(value as Record<string, unknown>, rest, change)
      : value;
  const child = copy[head];
  copy[head] = Array.isArray(child) ? child.map(descend) : descend(child);
  return copy;
}

/** Remove `field` from a response; a dotted path (`lines.cost`) is removed at its depth, through arrays. */
function withoutField(obj: Record<string, unknown>, field: string): Record<string, unknown> {
  return atPath(obj, field.split("."), (parent, leaf) => {
    delete parent[leaf];
  });
}

/**
 * Take `field` out of a request body wherever the store would write it: at its depth through objects and arrays, and
 * under a flat update key that names the path (`variants.0.cost`, `pricing.cost`) or one of its parents (`variants.0`).
 * `found` says whether anything was taken.
 */
function takeFromBody(
  body: Record<string, unknown>,
  field: string,
): { body: Record<string, unknown>; found: boolean } {
  const path = field.split(".");
  let found = false;
  const take = (parent: Record<string, unknown>, leaf: string) => {
    found = true;
    delete parent[leaf];
  };
  let out = atPath(body, path, take);
  for (const key of Object.keys(body)) {
    if (!key.includes(".")) continue;
    const named = key
      .split(".")
      .filter((segment) => !/^\d+$/.test(segment) && !segment.startsWith("$"));
    if (!named.every((segment, i) => segment === path[i])) continue;
    const rest = path.slice(named.length);
    if (rest.length === 0) {
      if (out === body) out = { ...body };
      take(out, key);
      continue;
    }
    // The key holds a parent of the path: the rest is inside its value.
    const inner = atPath({ value: out[key] }, ["value", ...rest], take);
    out = { ...out, [key]: inner.value };
  }
  return { body: out, found };
}

/** What an adapter can say about its schema; every part optional, as kits differ. */
interface SchemaProbe {
  getSchemaMetadata?: () => { fields?: Record<string, { type?: string } | undefined> } | undefined;
}

/**
 * Refuse a declared field path that could never match, so a mask or a write rule is never silently nothing: a path
 * with an empty, index or `[]` segment (an array is crossed by its name alone: `lines.cost`), and, where the adapter
 * describes its schema, a role rule (`visibleTo`, `writableBy`, `redactFor`) on a path under no field it has. A value the schema does not hold (a virtual, one a controller
 * adds) says so with `computed: true`. Test: `tests/permissions/field-paths.test.ts`.
 */
export function assertFieldPathsMatch(
  resource: string,
  declared: FieldPermissionMap | undefined,
  adapter: unknown,
): void {
  const paths = Object.entries(declared ?? {});
  if (paths.length === 0) return;
  const malformed = paths
    .filter(([path]) =>
      path.split(".").some((segment) => !/^[^\s[\]$]+$/.test(segment) || /^\d+$/.test(segment)),
    )
    .map(([path]) => path);
  if (malformed.length > 0) {
    throw bootError({
      code: "field-path-malformed",
      message:
        `Resource "${resource}" declares field permissions on ${malformed.map((p) => `"${p}"`).join(", ")}: a path names ` +
        "fields joined by dots and crosses an array by its name alone",
      fix: "write the path as field names joined by dots, with no index or brackets (`lines.cost`)",
    });
  }
  const probe = adapter as SchemaProbe | null | undefined;
  const known =
    typeof probe?.getSchemaMetadata === "function" ? probe.getSchemaMetadata()?.fields : undefined;
  if (!known || Object.keys(known).length === 0) return;
  const reaches = (path: string): boolean =>
    Object.entries(known).some(
      ([name, field]) =>
        name === path ||
        name.startsWith(`${path}.`) ||
        // Inside an object, an array or a reference the metadata does not list what it holds.
        (path.startsWith(`${name}.`) &&
          ["object", "array", "objectId"].includes(field?.type ?? "object")),
    );
  // `hidden()` is not judged against the schema: it guards a field an open schema never lists (a sign-in user's
  // password hash), and hiding what is not there answers nothing wrong.
  const absent = paths
    .filter(([path, perm]) => perm._type !== "hidden" && !perm.computed && !reaches(path))
    .map(([path]) => path);
  if (absent.length > 0) {
    throw bootError({
      code: "field-path-not-in-schema",
      message:
        `Resource "${resource}" declares field permissions on ${absent.map((p) => `"${p}"`).join(", ")}, which its schema ` +
        "does not have, so the rule would do nothing",
      fix: "correct the path, or state `computed: true` on a value the schema does not hold",
    });
  }
}

/**
 * Apply field-level READ permissions to a response object.
 * Strips hidden fields, enforces visibility, and applies redaction.
 *
 * @param data - The response object (mutated in place for performance)
 * @param fieldPermissions - Field permission map from resource config
 * @param userRoles - Current user's roles (empty array for unauthenticated)
 * @returns The filtered object
 */
export function applyFieldReadPermissions<T extends Record<string, unknown>>(
  data: T,
  fieldPermissions: FieldPermissionMap,
  userRoles: readonly string[],
): T {
  if (!data || typeof data !== "object") return data;

  // Normalize Mongoose documents to plain objects before spreading.
  // HydratedDocument's spread gives internal properties ($__, $isNew, etc.),
  // not the actual document fields — toObject() returns a proper plain object.
  const plain = isMongooseDoc(data) ? (data.toObject() as T) : data;
  let result: Record<string, unknown> = { ...plain };

  for (const [field, perm] of Object.entries(fieldPermissions)) {
    switch (perm._type) {
      case "hidden":
        result = withoutField(result, field);
        break;

      case "visibleTo":
        // Strip if user doesn't have any of the required roles
        if (!perm.roles?.some((r) => userRoles.includes(r))) {
          result = withoutField(result, field);
        }
        break;

      case "redactFor":
        // Redact if user HAS any of the specified roles
        if (perm.roles?.some((r) => userRoles.includes(r))) {
          const redacted = perm.redactValue === undefined ? "***" : perm.redactValue;
          if (field.includes(".")) {
            result = atPath(result, field.split("."), (parent, leaf) => {
              parent[leaf] = redacted;
            });
          } else result[field] = redacted;
        }
        break;

      case "writableBy":
        // Write-only permission — no effect on reads
        break;
    }
  }

  return result as T;
}

/**
 * The fields a caller may not read, as the response shows them: hidden, not visible to their roles, or redacted for
 * them. A query surface refuses these paths, because an order, a count, a distinct value or a cursor answers them.
 */
export function unreadableFieldPaths(
  fieldPermissions: FieldPermissionMap | undefined,
  userRoles: readonly string[],
): string[] {
  return Object.entries(fieldPermissions ?? {})
    .filter(([, perm]) => {
      const named = perm.roles?.some((r) => userRoles.includes(r)) ?? false;
      return (
        perm._type === "hidden" ||
        (perm._type === "visibleTo" && !named) ||
        (perm._type === "redactFor" && named)
      );
    })
    .map(([field]) => field);
}

/**
 * Result of applying write permissions — includes both the filtered body
 * and the list of fields that were stripped so callers can decide whether
 * to reject the request (secure default) or silently strip (legacy).
 */
export interface FieldWritePermissionResult<T extends Record<string, unknown>> {
  readonly body: T;
  readonly deniedFields: readonly string[];
}

/**
 * Apply field-level WRITE permissions to request body.
 *
 * Returns both the filtered body and the list of denied fields. Callers are
 * expected to reject the request when `deniedFields.length > 0` — silently
 * stripping fields hides misconfigurations and real attacks. See
 * `BodySanitizer` for the default policy.
 *
 * @param body - The request body (returns a new filtered copy)
 * @param fieldPermissions - Field permission map from resource config
 * @param userRoles - Current user's roles
 */
export function applyFieldWritePermissions<T extends Record<string, unknown>>(
  body: T,
  fieldPermissions: FieldPermissionMap,
  userRoles: readonly string[],
): FieldWritePermissionResult<T> {
  let result: Record<string, unknown> = { ...body };
  const deniedFields: string[] = [];
  const deny = (field: string) => {
    const taken = takeFromBody(result, field);
    if (!taken.found) return;
    deniedFields.push(field);
    result = taken.body;
  };

  for (const [field, perm] of Object.entries(fieldPermissions)) {
    switch (perm._type) {
      case "hidden":
        // Hidden fields can never be written
        deny(field);
        break;

      case "writableBy":
        // Only writable by specific roles
        if (!perm.roles?.some((r) => userRoles.includes(r))) deny(field);
        break;

      // visibleTo and redactFor don't affect writes (a public form may submit a
      // field only staff can read); server-computed fields belong in
      // fieldRules `systemManaged`, not here.
    }
  }

  return { body: result as T, deniedFields };
}

/**
 * The field permissions that apply to a caller.
 *
 * Elevated scope (platform admin) skips the ROLE-based rules (`visibleTo`,
 * `writableBy`, `redactFor`): elevation stands in for every role. It does not
 * skip `hidden()`, which is a statement about the field ("never in the API"),
 * not about who asks: a password hash stays out of an admin's response too.
 *
 * Every read and write surface (REST responses, BodySanitizer, the custom-route
 * write preHandler, MCP masking) resolves through this one function so the
 * elevated behaviour cannot drift between them.
 */
export function fieldPermissionsForScope(
  fieldPermissions: FieldPermissionMap | undefined,
  elevated: boolean,
): FieldPermissionMap | undefined {
  if (!fieldPermissions || !elevated) return fieldPermissions;
  const hidden = Object.entries(fieldPermissions).filter(([, perm]) => perm._type === "hidden");
  return hidden.length > 0 ? Object.fromEntries(hidden) : undefined;
}

// ---------------------------------------------------------------------------
// Role Resolution
// ---------------------------------------------------------------------------

/**
 * Resolve effective roles by merging global user roles with org-level roles.
 *
 * Global roles come from `req.user.role` (normalized via getUserRoles()).
 * Org roles come from `req.context.orgRoles` (set by BA adapter's org bridge).
 *
 * When no org context exists, returns global roles only — backward compatible.
 */
export function resolveEffectiveRoles(
  userRoles: readonly string[],
  orgRoles: readonly string[],
): string[] {
  if (orgRoles.length === 0) return [...userRoles];
  if (userRoles.length === 0) return [...orgRoles];
  return [...new Set([...userRoles, ...orgRoles])];
}
