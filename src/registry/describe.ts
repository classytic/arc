/**
 * The `arc describe` projection of one resource, without booting it: fields, permissions,
 * pipeline, routes, actions, aggregations, tenancy. The registry captures it at `register()`;
 * `/_resources`, `enumerateRoutes` and the resource manifest are views of it, and
 * `describeResourceV2` (MCP layer) adds the per-operation view on top.
 */

import { CRUD_OPERATIONS, DEFAULT_ID_FIELD, DEFAULT_UPDATE_METHOD } from "../constants.js";
import type { AggMeasureInput, AggregationConfig } from "../core/aggregation/types.js";
import type { ResourceDefinition } from "../core/defineResource.js";
import type { FieldPermissionMap } from "../permissions/fields.js";
import type { PermissionCheck } from "../permissions/types.js";
import type { PipelineConfig, PipelineStep } from "../pipeline/types.js";
import type {
  ActionsMap,
  CrudRouteKey,
  EventDefinition,
  MiddlewareConfig,
  RateLimitConfig,
  ResourcePermissions,
  RouteSchemaOptions,
} from "../types/index.js";

/**
 * A measure map in its op-tag form (`{ op: 'sum', field: 'price' }` → `'sum:price'`, a bare
 * count → `'count'`): how a measure reads to describe, OpenAPI and MCP.
 */
export function stringifyMeasureMap(
  measures: Record<string, AggMeasureInput>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [alias, m] of Object.entries(measures)) {
    if (typeof m === "string") out[alias] = m;
    else if ("field" in m && m.field) out[alias] = `${m.op}:${m.field}`;
    else out[alias] = m.op;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Output Schema
// ---------------------------------------------------------------------------

export interface DescribedResource {
  name: string;
  displayName: string;
  prefix: string;
  tag: string;
  module?: string;
  adapter: { type: string; name: string } | null;

  permissions: Record<string, PermissionDescription>;
  presets: string[];

  fields?: Record<string, FieldDescription>;
  pipeline?: PipelineDescription;

  routes: RouteDescription[];
  events: EventDescription[];

  /**
   * Declarative `POST /:id/action` entries surfaced for tooling parity
   * with OpenAPI/MCP. Empty when the resource declares no actions.
   */
  actions: ActionDescription[];
  /** Per-resource fallback for actions without their own permission. */
  actionPermissions?: PermissionDescription;
  /**
   * Declarative `GET /aggregations/:name` entries (v2.13). Empty when
   * the resource declares no aggregations.
   */
  aggregations: AggregationDescription[];

  schemaOptions?: RouteSchemaOptions;
  rateLimit?: RateLimitConfig | false;
  middlewares: string[];

  /**
   * 2.15.5+: multi-tenant + cascade metadata. Surfaced so audit scripts
   * answering "what cascades on org-delete?" or "what scopes by org?"
   * read from one source instead of grepping resource files. Mirrors
   * the registry projection — same shape consumed by
   * `getCascadingResources()` and `assertNoTenantData()`.
   */
  tenancy: {
    tenantField: string | false | undefined;
    /**
     * Resolved purge strategy — what `cascadeDeleteForOrganization`
     * actually runs (`hard` / `soft` / `anonymize` / `skip`) plus where
     * the rule came from (`declared` / `inferred-soft` / `inferred-hard`
     * / `disabled`).
     */
    purgeStrategy?: { type: string; source: string };
  };

  /**
   * 2.16: configured primary-key field. Defaults to `_id`; hosts pin it
   * to a domain handle (`slug`, `reportId`, `sku`) for non-Mongo schemas
   * — the CLI surfaces it so generated code / tooling can compose
   * `findOne` filters via the right key.
   */
  idField: string;
  /** How `PUT`/`PATCH /:id` mount for update. */
  updateMethod: "PUT" | "PATCH" | "both";
  /** The optimistic-concurrency field, when the resource declares `concurrency`. */
  versionField?: string;

  /** `schemaOptions.fieldRules` minus `hidden` and `systemManaged` entries. */
  fieldRules: Record<string, unknown>;
  /** Fields a list call may filter on (`schemaOptions.filterableFields`, else the query parser's). */
  filterableFields: string[];
}

interface ActionDescription {
  name: string;
  description?: string;
  hasSchema: boolean;
  permission: PermissionDescription;
  /**
   * 2.15.5: mount preference — `true` (default) for `POST /<prefix>/:id/action`,
   * `false` for `POST /<prefix>/action` (resource-root, no `:id`).
   */
  requiresId: boolean;
  /** Mount-point URL suffix derived from `requiresId`. */
  mount: "/:id/action" | "/action";
}

interface AggregationDescription {
  name: string;
  summary?: string;
  description?: string;
  groupBy: unknown;
  measures: string[];
  permission: PermissionDescription;
  requiresDateRange: boolean;
  hasRequiredFilters: boolean;
}

export interface PermissionDescription {
  type: "public" | "requireAuth" | "requireRoles" | "custom";
  roles?: readonly string[];
  /** An API key holding any of these scopes passes too. */
  serviceScopes?: readonly string[];
  /** The roles are needed but do not settle it: another condition decides per request. */
  conditional?: true;
  /** `allowPublic({ policy })`: public, but a row policy narrows what anyone sees. */
  rowFiltered?: true;
}

interface FieldDescription {
  type: string;
  roles?: readonly string[];
  redactValue?: unknown;
}

interface PipelineDescription {
  guards: PipelineStepDescription[];
  transforms: PipelineStepDescription[];
  interceptors: PipelineStepDescription[];
}

interface PipelineStepDescription {
  name: string;
  operations?: string[];
}

/** One wire route the resource mounts. */
export interface RouteDescription {
  kind: "crud" | "facets" | "custom" | "action" | "aggregation";
  method: string;
  path: string;
  operation: string;
  /** A custom route's own `operation`, when it declares one. */
  declaredOperation?: string;
  /** A custom route's controller-method name (the deprecated string `handler`). */
  handler?: string;
  summary?: string;
  description?: string;
  permission?: PermissionDescription;
}

interface EventDescription {
  name: string;
  description?: string;
  hasSchema: boolean;
  hasHandler: boolean;
}

// ---------------------------------------------------------------------------
// Permission Introspection
// ---------------------------------------------------------------------------

export function describePermission(check: unknown): PermissionDescription {
  if (!check || typeof check !== "function") {
    return { type: "custom" };
  }

  const fn = check as PermissionCheck;

  // allowPublic() sets _isPublic = true; allowPublic({ policy }) also sets _rowPolicy
  if (fn._isPublic === true) {
    return fn._rowPolicy ? { type: "public", rowFiltered: true } : { type: "public" };
  }

  // requireRoles() sets _roles = [...]
  if (Array.isArray(fn._roles)) {
    return {
      type: "requireRoles",
      roles: fn._roles as string[],
      ...(fn._serviceScopes?.length ? { serviceScopes: fn._serviceScopes } : {}),
      ...(fn._conditional ? { conditional: true } : {}),
    };
  }

  // requireAuth() — function that checks ctx.user
  // Infer from function source as a best-effort heuristic
  const src = check.toString();
  if (src.includes("ctx.user") && !src.includes("roles") && src.length < 200) {
    return { type: "requireAuth" };
  }

  return { type: "custom" };
}

function describePermissions(perms?: ResourcePermissions): Record<string, PermissionDescription> {
  if (!perms) return {};

  const result: Record<string, PermissionDescription> = {};
  for (const op of [...CRUD_OPERATIONS, "hardDelete"] as const) {
    const check = perms[op];
    if (check) {
      result[op] = describePermission(check);
    }
  }

  return result;
}

// ---------------------------------------------------------------------------
// Field Permission Introspection
// ---------------------------------------------------------------------------

function describeFields(
  fieldPerms?: FieldPermissionMap,
): Record<string, FieldDescription> | undefined {
  if (!fieldPerms || Object.keys(fieldPerms).length === 0) return undefined;

  const result: Record<string, FieldDescription> = {};
  for (const [field, perm] of Object.entries(fieldPerms)) {
    const desc: FieldDescription = { type: perm._type };
    if (perm.roles?.length) desc.roles = perm.roles;
    if (perm.redactValue !== undefined) desc.redactValue = perm.redactValue;
    result[field] = desc;
  }
  return result;
}

// ---------------------------------------------------------------------------
// Pipeline Introspection
// ---------------------------------------------------------------------------

function describePipeline(pipe?: PipelineConfig): PipelineDescription | undefined {
  if (!pipe) return undefined;

  const steps: PipelineStep[] = [];

  if (Array.isArray(pipe)) {
    steps.push(...pipe);
  } else {
    // Per-operation map — collect all unique steps
    const seen = new Set<string>();
    for (const opSteps of Object.values(pipe)) {
      if (Array.isArray(opSteps)) {
        for (const step of opSteps) {
          const key = `${step._type}:${step.name}`;
          if (!seen.has(key)) {
            seen.add(key);
            steps.push(step);
          }
        }
      }
    }
  }

  if (steps.length === 0) return undefined;

  const guards: PipelineStepDescription[] = [];
  const transforms: PipelineStepDescription[] = [];
  const interceptors: PipelineStepDescription[] = [];

  for (const step of steps) {
    const desc: PipelineStepDescription = { name: step.name };
    if (step.operations?.length) desc.operations = [...step.operations];

    switch (step._type) {
      case "guard":
        guards.push(desc);
        break;
      case "transform":
        transforms.push(desc);
        break;
      case "interceptor":
        interceptors.push(desc);
        break;
    }
  }

  return { guards, transforms, interceptors };
}

// ---------------------------------------------------------------------------
// Route Introspection
// ---------------------------------------------------------------------------

function describeRoutes(resource: ResourceDefinition<unknown>): RouteDescription[] {
  const routes: RouteDescription[] = [];

  // Default CRUD routes, as they mount: `updateMethod: 'both'` is two routes, facets sit beside list.
  if (!resource.disableDefaultRoutes) {
    const disabled = new Set(resource.disabledRoutes ?? []);
    const updateMethod = resource.updateMethod ?? DEFAULT_UPDATE_METHOD;
    const crudOps: ReadonlyArray<{ method: string; suffix: string; op: CrudRouteKey }> = [
      { method: "GET", suffix: "", op: "list" },
      { method: "GET", suffix: "/:id", op: "get" },
      { method: "POST", suffix: "", op: "create" },
      ...(updateMethod === "both"
        ? (["PUT", "PATCH"] as const).map((method) => ({
            method,
            suffix: "/:id",
            op: "update" as const,
          }))
        : [{ method: updateMethod, suffix: "/:id", op: "update" as const }]),
      { method: "DELETE", suffix: "/:id", op: "delete" },
    ];

    for (const { method, suffix, op } of crudOps) {
      if (disabled.has(op)) continue;
      const route: RouteDescription = {
        kind: "crud",
        method,
        path: `${resource.prefix}${suffix}`,
        operation: op,
      };
      const perm = resource.permissions[op];
      if (perm) route.permission = describePermission(perm);
      routes.push(route);
      if (op === "list" && resource.facets) {
        routes.push({
          kind: "facets",
          method: "GET",
          path: `${resource.prefix}/facets`,
          operation: "facets",
          ...(perm ? { permission: describePermission(perm) } : {}),
        });
      }
    }
  }

  // Custom routes — recognize 2.16's `controllerMethod` field as well as
  // the legacy string / function `handler`. Without this, a route declared
  // with `controllerMethod: (c) => c.getStats` shows up as `operation:
  // 'custom'` even though the function-ref form carries every bit of intent
  // the string form did.
  for (const ar of resource.routes ?? []) {
    const arWithRef = ar as typeof ar & {
      controllerMethod?: (controller: unknown) => unknown;
    };
    let operation: string;
    if (typeof ar.handler === "string") {
      operation = ar.handler;
    } else if (typeof arWithRef.controllerMethod === "function") {
      // Function-ref form — use the explicit `operation` if declared,
      // else fall back to the function's `name` (TS compiler usually
      // preserves it for named arrows / methods).
      operation = ar.operation ?? arWithRef.controllerMethod.name ?? "controllerMethod";
    } else {
      operation = ar.operation ?? "custom";
    }
    routes.push({
      kind: "custom",
      method: ar.method,
      path: `${resource.prefix}${ar.path}`,
      operation,
      ...(ar.operation !== undefined ? { declaredOperation: ar.operation } : {}),
      ...(typeof ar.handler === "string" ? { handler: ar.handler } : {}),
      summary: ar.summary,
      description: ar.description,
      permission: describePermission(ar.permissions),
    });
  }

  // Action mounts — surface BOTH id-bound and id-less paths so the CLI
  // output matches what the registry / OpenAPI / MCP emit. Pre-2.15.5
  // there was only `/:id/action`; the resource-root mount lights up
  // when at least one action declares `id: false`.
  if (resource.actions && Object.keys(resource.actions).length > 0) {
    const entries = Object.entries(resource.actions);
    const hasIdBound = entries.some(([, e]) => typeof e === "function" || e.id !== false);
    const hasIdLess = entries.some(([, e]) => typeof e !== "function" && e.id === false);
    if (hasIdBound) {
      routes.push({
        kind: "action",
        method: "POST",
        path: `${resource.prefix}/:id/action`,
        operation: "action",
      });
    }
    if (hasIdLess) {
      routes.push({
        kind: "action",
        method: "POST",
        path: `${resource.prefix}/action`,
        operation: "action",
      });
    }
  }

  // Aggregation routes (v2.13) — one GET path per declared aggregation.
  // Earlier describe runs silently dropped these; now they appear in the
  // wire surface alongside CRUD / actions.
  for (const [name, agg] of Object.entries(resource.aggregations ?? {})) {
    routes.push({
      kind: "aggregation",
      method: "GET",
      path: `${resource.prefix}/aggregations/${name}`,
      operation: `aggregation:${name}`,
      ...(agg.summary ? { summary: agg.summary } : {}),
    });
  }

  return routes;
}

// ---------------------------------------------------------------------------
// Event Introspection
// ---------------------------------------------------------------------------

function describeEvents(
  resourceName: string,
  events?: Record<string, EventDefinition>,
): EventDescription[] {
  if (!events) return [];

  return Object.entries(events).map(([action, def]) => ({
    name: `${resourceName}:${action}`,
    description: def.description,
    hasSchema: !!def.schema,
    hasHandler: !!def.handler,
  }));
}

// ---------------------------------------------------------------------------
// Action Introspection
// ---------------------------------------------------------------------------

/**
 * Surface declarative `actions:` so the CLI matches what OpenAPI / MCP /
 * the registry already emit for the same definition. Resolves each
 * action's permission via the same fallback chain runtime uses:
 * per-action `permissions` → resource-level `actionPermissions` → custom.
 */
function describeActions(
  actions: ActionsMap | undefined,
  fallback?: PermissionCheck,
): ActionDescription[] {
  if (!actions) return [];
  return Object.entries(actions).map(([name, entry]) => {
    // Function-shorthand actions are always id-bound (legacy default);
    // only object-form definitions can opt out via `id: false`. Keep
    // the projection identical to what `buildResourceManifest` /
    // `RegistryEntry.actions` emit so AI agents / FE codegen reading
    // from any of those surfaces see the same shape.
    if (typeof entry === "function") {
      return {
        name,
        hasSchema: false,
        permission: describePermission(fallback),
        requiresId: true,
        mount: "/:id/action",
      };
    }
    const requiresId = entry.id !== false;
    return {
      name,
      description: entry.description,
      hasSchema: !!entry.schema,
      permission: describePermission(entry.permissions ?? fallback),
      requiresId,
      mount: requiresId ? "/:id/action" : "/action",
    };
  });
}

// ---------------------------------------------------------------------------
// Aggregation Introspection
// ---------------------------------------------------------------------------

/**
 * Surface declarative `aggregations:` (v2.13). Reuses
 * `stringifyMeasureMap` from the registry so the measure render matches
 * OpenAPI/MCP byte-for-byte — single source of truth for `'sum:price'`
 * vs `'count'` vs `'percentile:latency:0.95'`.
 */
function describeAggregations(
  aggregations: Record<string, AggregationConfig> | undefined,
): AggregationDescription[] {
  if (!aggregations) return [];
  return Object.entries(aggregations).map(([name, entry]) => ({
    name,
    summary: entry.summary,
    description: entry.description,
    groupBy: entry.groupBy,
    measures: Object.values(stringifyMeasureMap(entry.measures)),
    permission: describePermission(entry.permissions),
    requiresDateRange: !!entry.requireDateRange,
    hasRequiredFilters: !!entry.requireFilters && entry.requireFilters.length > 0,
  }));
}

// ---------------------------------------------------------------------------
// Middleware Introspection
// ---------------------------------------------------------------------------

function describeMiddlewares(middlewares?: MiddlewareConfig): string[] {
  if (!middlewares) return [];

  const ops: string[] = [];
  for (const [op, handlers] of Object.entries(middlewares)) {
    if (handlers?.length) {
      ops.push(`${op}(${handlers.length})`);
    }
  }
  return ops;
}

// ---------------------------------------------------------------------------
// Main Describe Function
// ---------------------------------------------------------------------------

/**
 * Programmatic entry for the same surface the `arc describe` CLI emits per
 * resource. Exported so cross-surface contract tests can verify that the
 * CLI describe output stays in lockstep with registry / OpenAPI / MCP.
 * Hosts that want a JSON dump of one resource without spawning the CLI
 * can call this directly.
 */
export function describeResource(
  resource: ResourceDefinition<unknown>,
  module?: string,
): DescribedResource {
  return {
    name: resource.name,
    displayName: resource.displayName,
    prefix: resource.prefix,
    tag: resource.tag,
    module,

    adapter: resource.adapter ? { type: resource.adapter.type, name: resource.adapter.name } : null,

    permissions: describePermissions(resource.permissions),
    presets: resource._appliedPresets ?? [],

    fields: describeFields(resource.fields),
    pipeline: describePipeline(resource.pipe),

    routes: describeRoutes(resource),
    events: describeEvents(resource.name, resource.events),

    actions: describeActions(resource.actions, resource.actionPermissions),
    actionPermissions: resource.actionPermissions
      ? describePermission(resource.actionPermissions)
      : undefined,
    aggregations: describeAggregations(resource.aggregations),

    schemaOptions:
      Object.keys(resource.schemaOptions ?? {}).length > 0 ? resource.schemaOptions : undefined,
    rateLimit: resource.rateLimit,
    middlewares: describeMiddlewares(resource.middlewares),

    // Surface multi-tenant + cascade metadata. Reads `resolvedTenantPurge`
    // (computed once at boot by `resolveTenantPurge`) so the CLI answer
    // matches what `cascadeDeleteForOrganization` actually runs — no
    // inference at the describe call site.
    tenancy: {
      tenantField: resource.tenantField,
      ...(resource.resolvedTenantPurge
        ? {
            purgeStrategy: {
              type: resource.resolvedTenantPurge.strategy.type,
              source: resource.resolvedTenantPurge.source,
            },
          }
        : {}),
    },

    // 2.16 — primary-key field. Defaults to `_id`. Hosts pin it via
    // `idField: 'slug' | 'reportId' | …` for non-Mongo schemas; the CLI
    // surfaces it so codegen reading describe() composes the right
    // `findOne` filter.
    idField: resource.idField ?? DEFAULT_ID_FIELD,
    updateMethod: resource.updateMethod ?? DEFAULT_UPDATE_METHOD,
    ...(resource.versionField !== undefined ? { versionField: resource.versionField } : {}),

    fieldRules: visibleFieldRules(resource.schemaOptions?.fieldRules),
    filterableFields: [
      ...(resource.schemaOptions?.filterableFields ??
        resource.queryParser?.allowedFilterFields ??
        []),
    ],
  };
}

/**
 * `fieldRules` without `hidden: true` / `systemManaged: true` entries: what an agent may see is
 * what `fieldRulesToZod` leaves in tool input schemas (no tenant keys, no internal fields).
 */
function visibleFieldRules(
  fieldRules: Record<string, unknown> | undefined,
): Record<string, unknown> {
  if (!fieldRules) return {};
  const out: Record<string, unknown> = {};
  for (const [name, rule] of Object.entries(fieldRules)) {
    const flags: { hidden?: unknown; systemManaged?: unknown } =
      rule && typeof rule === "object" ? rule : {};
    if (flags.hidden === true || flags.systemManaged === true) continue;
    out[name] = rule;
  }
  return out;
}
