/**
 * Field-rule predicates — single source of truth for "which fields are
 * allowed in responses / select / distinct / aggregations / etc."
 *
 * arc's `fieldRules` carry several flags with overlapping but distinct
 * intent. Concentrating the rules here prevents the historical bug where
 * different code paths used different combinations of flags to mean the
 * same thing. Specifically: `systemManaged` is a **write rule** (the
 * server stamps the value, clients can't PATCH it) — it does NOT control
 * visibility. Conflating it with `hidden` is what caused the aggregation,
 * `_distinct`, and `select=` strips to over-block legitimate reads of
 * server-stamped fields like `createdAt` / `status` / `priority`.
 *
 * Visibility / read decisions:
 *   - `hidden: true` → omit from responses, don't accept in `select`,
 *     don't expose via `_distinct`, don't aggregate (unless
 *     `aggregable: true` overrides on agg).
 *   - everything else → readable.
 *
 * The RESPONSE half is not enforced by the predicates in this file — they
 * gate `select` / `_distinct` / aggregations only. Response omission runs
 * through the field-PERMISSION stripper (`applyFieldReadPermissions`), which
 * `arcDecorator` feeds via `deriveHiddenFieldPermissions`. One stripper, two
 * ways to declare it. Until that derivation existed the promise above was
 * true of three surfaces and false of the fourth, so a resource declaring
 * `fieldRules: { secret: { hidden: true } }` returned the secret in every
 * payload — see `tests/core/hidden-field-response.test.ts`.
 *
 * Write decisions (handled in BodySanitizer / mergeFieldRuleConstraints
 * — NOT here):
 *   - `systemManaged` / `readonly` / `immutable` → strip on writes.
 *
 * Aggregation decisions (handled in `aggregation/validate.ts`):
 *   - default = block iff `hidden`
 *   - `aggregable: true` overrides hidden (escape hatch)
 *   - `aggregable: false` overrides default-allow (explicit deny)
 */

import {
  fieldPermissionsForScope,
  resolveEffectiveRoles,
  unreadableFieldPaths,
} from "../permissions/fields.js";
import { getUserRoles } from "../permissions/types.js";
import { isElevated, isMember, PUBLIC_SCOPE } from "../scope/types.js";
import type {
  ArcFieldRule,
  ArcInternalMetadata,
  IRequestContext,
  RouteSchemaOptions,
} from "../types/index.js";

/**
 * True when the field is allowed to appear in client-readable surfaces
 * (response payloads, `select=` whitelists, `_distinct` queries).
 *
 * Mirror of every read-side gate. Don't reach for `rules.systemManaged`
 * here — that's a write rule.
 */
export function isFieldReadable(rule: ArcFieldRule | undefined): boolean {
  if (!rule) return true;
  return rule.hidden !== true;
}

/**
 * Does `path` touch a blocked field? The ONE path rule every read surface uses: blocked by its own
 * name or by ANY ancestor (a rule on a parent covers its children). With `descendants`, a blocked
 * field UNDER `path` counts too — for surfaces that return the value raw (`_distinct`, aggregation
 * groups, a sort), where the parent object carries the hidden child. An array index is not a name:
 * `variants.0.cost` is `variants.cost`.
 */
export function pathTouchesBlocked(
  path: string,
  blocked: ReadonlySet<string>,
  options: { descendants?: boolean } = {},
): boolean {
  const named = path.replace(/\.\d+(?=\.|$)/g, "");
  if (named !== path && pathTouchesBlocked(named, blocked, options)) return true;
  if (blocked.has(path)) return true;
  for (let dot = path.indexOf("."); dot > 0; dot = path.indexOf(".", dot + 1)) {
    if (blocked.has(path.slice(0, dot))) return true;
  }
  if (options.descendants) {
    const prefix = `${path}.`;
    for (const field of blocked) if (field.startsWith(prefix)) return true;
  }
  return false;
}

/**
 * The set of field names blocked from read-side surfaces (used by
 * `QueryResolver.sanitizeSelectAny` and `BaseCrudController._distinct`).
 *
 * Returns `null` (not an empty array) when there are no rules to apply,
 * so call-sites can early-out without creating empty allocations.
 */
export function collectReadBlockedFields(
  schemaOptions: RouteSchemaOptions | undefined,
): Set<string> | null {
  const fieldRules = schemaOptions?.fieldRules;
  if (!fieldRules) return null;
  const blocked = new Set<string>();
  for (const [field, rule] of Object.entries(fieldRules)) {
    if (!rule) continue;
    if (!isFieldReadable(rule)) blocked.add(field);
  }
  return blocked.size > 0 ? blocked : null;
}

/**
 * Every path THIS caller may not read: the resource's hidden fields plus what its `fields` permissions keep from their
 * roles. The one set `_distinct`, facets, filters, sorts and keyset cursors are checked against, so a query never
 * answers what the response masks. Test: `tests/core/caller-field-queries.test.ts`.
 */
export function readBlockedForCaller(
  schemaOptions: RouteSchemaOptions | undefined,
  req: Pick<IRequestContext, "user" | "metadata"> | undefined,
  meta?: ArcInternalMetadata,
): Set<string> | null {
  const hidden = collectReadBlockedFields(schemaOptions);
  const context = meta ?? (req?.metadata as ArcInternalMetadata | undefined);
  const scope = context?._scope ?? PUBLIC_SCOPE;
  const perms = fieldPermissionsForScope(context?.arc?.fields, isElevated(scope));
  if (!perms) return hidden;
  const roles = resolveEffectiveRoles(
    getUserRoles(req?.user as Record<string, unknown> | undefined),
    isMember(scope) ? scope.orgRoles : [],
  );
  const kept = unreadableFieldPaths(perms, roles);
  if (kept.length === 0) return hidden;
  return new Set([...(hidden ?? []), ...kept]);
}
