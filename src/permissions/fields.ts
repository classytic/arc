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
   * All users can still read the field. Users without the role
   * have the field silently stripped from write operations.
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
 * Remove a dotted path from `obj` without mutating what it shares: every object on the path is
 * copied, and an array on the path has the rest of the path removed from each element.
 */
function withoutPath(
  obj: Record<string, unknown>,
  segments: readonly string[],
): Record<string, unknown> {
  const [head, ...rest] = segments;
  if (head === undefined || !Object.hasOwn(obj, head)) return obj;
  const copy = { ...obj };
  if (rest.length === 0) {
    delete copy[head];
    return copy;
  }
  const strip = (value: unknown): unknown =>
    value !== null && typeof value === "object" && !Array.isArray(value)
      ? withoutPath(value as Record<string, unknown>, rest)
      : value;
  const child = copy[head];
  copy[head] = Array.isArray(child) ? child.map(strip) : strip(child);
  return copy;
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
        // Always strip; a dotted path (`lines.cost`) is removed at its depth, through arrays.
        if (field.includes(".")) result = withoutPath(result, field.split("."));
        else delete result[field];
        break;

      case "visibleTo":
        // Strip if user doesn't have any of the required roles
        if (!perm.roles?.some((r) => userRoles.includes(r))) {
          delete result[field];
        }
        break;

      case "redactFor":
        // Redact if user HAS any of the specified roles
        if (perm.roles?.some((r) => userRoles.includes(r))) {
          result[field] = perm.redactValue ?? "***";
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
  const result = { ...body };
  const deniedFields: string[] = [];

  for (const [field, perm] of Object.entries(fieldPermissions)) {
    switch (perm._type) {
      case "hidden":
        // Hidden fields can never be written
        if (field in result) {
          deniedFields.push(field);
          delete result[field];
        }
        break;

      case "writableBy":
        // Only writable by specific roles
        if (field in result && !perm.roles?.some((r) => userRoles.includes(r))) {
          deniedFields.push(field);
          delete result[field];
        }
        break;

      // visibleTo and redactFor don't affect writes (a public form may submit a
      // field only staff can read); server-computed fields belong in
      // fieldRules `systemManaged`, not here.
    }
  }

  return { body: result, deniedFields };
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
