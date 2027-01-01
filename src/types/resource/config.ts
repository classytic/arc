/**
 * `ResourceConfig` — the input shape of `defineResource()` — plus the
 * resource-level permission map and the CRUD controller alias.
 */

import type { DataAdapter } from "@classytic/repo-core/adapter";
import type { RouteHandlerMethod } from "fastify";
import type { PermissionCheck } from "../../permissions/types.js";
import type { AnyRecord } from "../base.js";
import type { ControllerLike, IController } from "../handlers.js";
import type { ActionsMap } from "./actions.js";
import type { ResourceCacheConfig } from "./cache.js";
import type { EventDefinition } from "./events.js";
import type { ResourceExtensions } from "./extensions.js";
import type { ResourceHooks } from "./hooks.js";
import type { PresetResult } from "./presets.js";
import type { RateLimitConfig } from "./rate-limit.js";
import type { RouteDefinition } from "./routes.js";
import type {
  CrudRouteKey,
  CrudSchemas,
  MiddlewareConfig,
  OpenApiSchemas,
  RouteSchemaOptions,
} from "./schemas.js";
import type { OnTenantDeleteConfig } from "./tenant.js";
import type { ResourceWrites } from "./writes.js";

/**
 * Built-in write routes whose retry must not execute twice: each listed op answers a
 * keyless call with 400 `arc.idempotency_key_required` and dedupes a keyed one. Needs
 * `idempotencyPlugin` enabled; boot refuses an op that is not mounted.
 */
export interface ResourceIdempotencyConfig {
  readonly required: readonly ("create" | "update" | "delete")[];
}

/** Standard controller type alias for CRUD operations. */
export type CrudController<TDoc> = IController<TDoc>;

/** Resource-level permissions — only `PermissionCheck` functions allowed. */
export interface ResourcePermissions {
  list?: PermissionCheck;
  get?: PermissionCheck;
  create?: PermissionCheck;
  update?: PermissionCheck;
  delete?: PermissionCheck;
  /**
   * Who may erase a record for good (`DELETE ?hard=true`, or `{ mode: "hard" }` in the body, bulk
   * included), beside `delete`. Unset: nobody, and such a call is a 403.
   */
  hardDelete?: PermissionCheck;
}

/** A resource's MCP settings beyond on/off. */
export interface ResourceMcpConfig {
  /** The resource segment of its tool names (`<name>_<operation>`); default the resource `name`. */
  readonly name?: string;
}

export interface ResourceConfig<TDoc = AnyRecord> {
  name: string;
  displayName?: string;
  tag?: string;
  /** Defaults to the plural of `name` (`/categories`) if not provided. */
  prefix?: string;
  /**
   * Skip the global `resourcePrefix` from `createApp()`. The resource
   * registers at its own `prefix` (or the plural of `name` (`/categories`)) directly on root.
   * Useful for webhooks, health, admin routes that shouldn't be under
   * `/api/v1`.
   *
   * @example
   * ```typescript
   * defineResource({ name: 'webhook', prefix: '/webhooks', skipGlobalPrefix: true })
   * ```
   */
  skipGlobalPrefix?: boolean;
  /** Optional for service-pattern resources */
  adapter?: DataAdapter<TDoc>;
  /** Controller instance — accepts any object with CRUD methods. */
  controller?: IController<TDoc> | ControllerLike;
  /**
   * Bind a CRUD write slot to a DOMAIN COMMAND, keeping arc's request
   * pipeline. Arc still sanitizes against the resource's field rules, injects
   * the tenant field, stamps the actor and runs the hook sandwich — then calls
   * your verb where it would have called `repository.create/update/delete`.
   *
   * Reach for this whenever the kernel behind the resource owns a GUARDED
   * write (a verb that refuses once a document is posted / closed / locked).
   * Overriding the controller method instead silently drops the pipeline —
   * see `ResourceWrites` for the two-way trap this closes.
   *
   * @example
   * ```typescript
   * writes: {
   *   create: (data, ctx) => engine.invoices.createDraft(data, resolveCtx(ctx.req)),
   *   update: (id, data, ctx) => engine.invoices.updateDraft(id, data, resolveCtx(ctx.req)),
   *   delete: (id, ctx) => engine.invoices.deleteDraft(id, resolveCtx(ctx.req)),
   * }
   * ```
   */
  writes?: ResourceWrites<TDoc>;
  /**
   * Run every CRUD write (and its declared verb) inside a repository
   * transaction with TRANSIENT-conflict retry (repo-core
   * `retryingTransaction`): begin → persistence/verb → commit, re-run on the
   * kit-classified conflicts only, jittered bounded backoff.
   *
   * Contract: before/around hooks run ONCE (outside the retry); the
   * persistence step may re-run, which is safe by construction when side
   * effects go through the tx-bound repository (they roll back) or an outbox
   * row; after-hooks run once, post-commit. A `VersionConflictError`
   * (`ifVersion` CAS) is NOT transient and surfaces as 409.
   *
   * Boot-fatal when the adapter's repository has no `withTransaction`
   * (capability `transactions: false`) — a requested transactional envelope
   * that silently degrades is the defect, not a mode.
   */
  transactional?: boolean;
  /**
   * Optimistic concurrency over HTTP (RFC 9110). Reads send `ETag: "<version>"`; an update
   * with `If-Match` applies only at that version (else 412), and EVERY default update is a CAS
   * write on the version it loaded (else 409) — so the version, and the ETag, change on every
   * write. With `writes.update` declared, arc still answers a stale `If-Match` with 412, but the
   * CAS is the verb's job: it receives `ctx.expectedVersion` (see `MutationWriteContext`).
   * `versionField` defaults to `'__v'`. Boot-fatal on a repository without the
   * `optimisticConcurrency` capability.
   */
  concurrency?: { versionField?: string };
  queryParser?: unknown;
  permissions?: ResourcePermissions;
  schemaOptions?: RouteSchemaOptions;
  openApiSchemas?: OpenApiSchemas;
  /** Custom JSON schemas (override Arc-generated). */
  customSchemas?: Partial<CrudSchemas>;
  /** Preset names, objects, or PresetResult values. */
  presets?: Array<string | PresetResult | { name: string; [key: string]: unknown }>;
  hooks?: ResourceHooks;
  /**
   * Functional pipeline — guards, transforms, interceptors. Flat array
   * (all operations) or per-operation map.
   *
   * @example
   * ```typescript
   * pipe: pipe(isActive, slugify, timing),
   * pipe: { create: pipe(isActive, slugify), list: pipe(timing) },
   * ```
   */
  pipe?: import("../../pipeline/types.js").PipelineConfig;
  /**
   * Field-level permissions — control visibility and writability per role.
   *
   * @example
   * ```typescript
   * fields: {
   *   salary: fields.visibleTo(['admin', 'hr']),
   *   password: fields.hidden(),
   * }
   * ```
   */
  fields?: import("../../permissions/fields.js").FieldPermissionMap;
  /**
   * Policy for requests that include fields the caller can't write.
   *
   * - `'reject'` (default, secure): 403 with the denied field names.
   *   Surfaces misconfigurations and write-side permission violations
   *   instead of silently dropping them.
   * - `'strip'`: legacy silent-drop behaviour — only opt in when migrating
   *   pre-2.9 code that relied on the permissive default.
   */
  onFieldWriteDenied?: "reject" | "strip";
  /**
   * What to do when an UPDATE body carries an `immutable` /
   * `immutableAfterCreate` field. Default `'reject'` (403);
   * `ARC_STRICT_IMMUTABLE_WRITES=false` makes `'strip'` the fleet-wide default.
   *
   * `'strip'` answers 200 with the field unchanged. Kept separate from
   * `onFieldWriteDenied` so a host whose clients echo a full object back in a
   * PATCH can relax this alone: the sanitizer has no stored document to tell an
   * unchanged echo from a real change.
   */
  onImmutableWrite?: "reject" | "strip";
  middlewares?: MiddlewareConfig;
  /**
   * PreHandler guards auto-applied to **every** route on this resource
   * (CRUD + custom + preset). Runs after auth/permissions, before
   * per-route `preHandler`. Use for mode gates, tenant checks, feature
   * flags — anything that applies to every endpoint.
   */
  routeGuards?: RouteHandlerMethod[];
  /**
   * Custom routes beyond CRUD. Presets also merge their routes here.
   *
   * **Route handlers return `IControllerResponse<T>` shape** —
   * `{ data, status?, meta?, headers? }`. Returning a bare value (array,
   * object, primitive) is supported via auto-envelope (2.17+) but the
   * explicit envelope is the canonical contract — declared `fields:`
   * permissions, custom `status`, `meta`, and `headers` only work when
   * you return the envelope. Declare a route's function via `rawHandler` to opt out of
   * arc's pipeline entirely (custom streaming, SSE, manual `reply.send()`).
   *
   * **Path collisions with auto-CRUD are detected at `defineResource()` time.**
   * If you declare a route that shares method+path with an auto-CRUD op
   * (e.g. `POST /` collides with `create`), validation throws with the
   * exact `crud` line to add. Use one of:
   *   - `crud: { list: true, get: true, update: true, delete: true }` — leave `create` out
   *   - `crud: false` — turn off all auto-CRUD on this resource
   *
   * @example Custom route alongside default CRUD:
   * ```typescript
   * routes: [
   *   { method: 'GET', path: '/stats', permissions: requireAuth(),
   *     handler: async (ctx) => ({ data: await stats(ctx.scope) }) },
   *   { method: 'POST', path: '/webhook', rawHandler: webhookFn, permissions: allowPublic() },
   * ]
   * ```
   *
   * @example Custom POST replacing the auto-CRUD `create`:
   * ```typescript
   * crud: { list: true, get: true, update: true, delete: true },
   * routes: [
   *   { method: 'POST', path: '/', handler: customCreate, permissions: requireAuth() },
   * ]
   * ```
   */
  routes?: RouteDefinition[];
  /**
   * State-transition actions → unified `POST /:id/action` endpoint.
   * Each action can be a bare handler or full config with permissions
   * + schema.
   *
   * @example
   * ```typescript
   * actions: {
   *   approve: async (id, data, req) => service.approve(id, req.user._id),
   *   cancel: {
   *     handler: async (id, data, req) => service.cancel(id, data.reason, req.user._id),
   *     permissions: requireRoles(['admin']),
   *     schema: { reason: { type: 'string' } },
   *   },
   * },
   * actionPermissions: auth(),
   * ```
   */
  actions?: ActionsMap;
  /**
   * Fallback permission for actions without per-action permissions.
   * Only applies when `actions` is defined.
   */
  actionPermissions?: PermissionCheck;
  /**
   * Declarative aggregations (v2.13) — generate `GET /:resource/aggregations/:name`
   * routes from the portable `AggRequest` IR. Each entry pins permissions,
   * filters, lookups, measures, sort, limit, plus big-data safety knobs
   * (timeout, maxGroups, requireDateRange, indexHint, materialized).
   *
   * @example
   * ```ts
   * defineResource({
   *   name: 'order',
   *   aggregations: {
   *     revenueByStatus: defineAggregation({
   *       groupBy: 'status',
   *       measures: { count: 'count', revenue: 'sum:totalPrice' },
   *       permissions: requireRoles(['admin']),
   *       requireDateRange: { field: 'createdAt', maxRangeDays: 90 },
   *       timeout: 5000,
   *       maxGroups: 1000,
   *       cache: { staleTime: 60 },
   *     }),
   *   },
   * });
   * ```
   */
  aggregations?: import("../../core/aggregation/types.js").AggregationsMap;
  /**
   * Turn off ALL auto-CRUD routes for this resource.
   *
   * @deprecated Use `crud: false`. Warns once per process; removed in the
   * next minor.
   */
  disableDefaultRoutes?: boolean;
  /**
   * Specific routes to disable (negative-form opt-out).
   *
   * @deprecated Use the `crud` allow-list: `disabledRoutes: ['delete']`
   * becomes `crud: { list: true, get: true, create: true, update: true }`.
   * Warns once per process; removed in the next minor.
   */
  disabledRoutes?: CrudRouteKey[];
  /**
   * Declarative CRUD allow-list — what's ENABLED is explicit (positive form).
   * The one CRUD-disable spelling. A new CRUD op added in a future arc release
   * never mounts silently, because every op is opt-in.
   *
   * - `crud: { list: true, get: true }` — only `list` + `get` mount;
   *   `create` / `update` / `delete` are NOT mounted.
   * - `crud: false` — no auto-CRUD at all (custom `routes` / `actions` /
   *   `aggregations` still mount).
   * - `crud: undefined` (default) — every op mounts.
   *
   * @example
   * ```ts
   * defineResource({
   *   name: 'audit-log',
   *   crud: { list: true, get: true },  // read-only — no create/update/delete
   *   permissions: { list: requireRoles(['admin']), get: requireRoles(['admin']) },
   * });
   * ```
   */
  crud?: false | { [K in CrudRouteKey]?: boolean };
  /**
   * Field name used for multi-tenant scoping (default: 'organizationId').
   * Override to match your schema: 'workspaceId', 'tenantId', etc.
   */
  tenantField?: string | false;
  /**
   * How `cascadeDeleteForOrganization` treats this resource's rows. Absent
   * means the resource is NEVER touched by the cascade — participation is
   * opt-in. Strategies: `hard` (GDPR erase) · `soft` (`deleted`+`deletedAt`,
   * pair with a TTL) · `anonymize` (keep the row for legal retention, clear
   * PII; values static or `(doc) => value`) · `skip` (explicit opt-out,
   * `reason` MANDATORY and surfaced in audit reports).
   *
   * `priority` (default 100) orders leaf data before aggregates — 10 bulk
   * logs, 50 business entities. Groups are BARRIERS: every priority-10
   * resource finishes before any priority-50 starts. `batchSize` chunks the
   * underlying `purgeByField` (kit default ~1000).
   */
  onTenantDelete?: OnTenantDeleteConfig;
  /**
   * Default sort applied to `list` responses when the request doesn't
   * specify one. Arc's built-in default is `-createdAt` (Mongo convention).
   *
   *   - `string` — override (e.g. `'-created_at'`, `'-id'`).
   *   - `false` — disable the default entirely. The adapter returns rows
   *     in its native order (primary-key order on most kits). **Use this
   *     for SQL/Drizzle resources that don't declare a `createdAt`
   *     column** — without it, the framework default would compile to
   *     `ORDER BY "createdAt" DESC` against a missing column.
   *
   * @example
   * ```ts
   * defineResource({ name: 'metric', defaultSort: '-recordedAt' });
   * defineResource({ name: 'tag', defaultSort: false }); // no default sort
   * ```
   */
  defaultSort?: string | false;
  /**
   * Primary key field name (default: '_id').
   *
   * Type-narrowed to `keyof TDoc` when `defineResource<TDoc>` is called
   * with a typed document interface — autocomplete for valid field names
   * — while still accepting any string when TDoc is `unknown` /
   * `AnyRecord` so adapters with dynamic shapes still work.
   *
   * @example
   * ```ts
   * defineResource<IJob>({ idField: 'jobId' })  // ← autocompletes from IJob fields
   * defineResource({ idField: 'sku' })          // ← any string allowed
   * ```
   */
  idField?: (keyof TDoc & string) | (string & {});
  /**
   * Further unique keys `GET`, `PATCH`, `DELETE /:id` and an action's `:id` accept, tried in
   * order after `idField` — a business number beside `_id`. Same tenant and row-policy scope as
   * the primary lookup; a `writes` verb receives the row's repository key.
   */
  lookupFields?: readonly ((keyof TDoc & string) | (string & {}))[];
  /** For grouping in registry */
  module?: string;
  /** Domain events */
  events?: Record<string, EventDefinition>;
  /** Skip schema validation */
  skipValidation?: boolean;
  /** Don't register in introspection */
  skipRegistry?: boolean;
  /**
   * Fail-closed permission invariant. When `true`, any enabled CRUD op — read
   * or write — that mounts WITHOUT a permission gate is a FATAL define-time
   * error: `defineResource()` throws. A public catalog states it:
   * `permissions: { list: allowPublic(), get: allowPublic() }`.
   *
   * On by default. `false` here, or `ARC_STRICT_PERMISSIONS=false` app-wide,
   * downgrades an ungated write to a warning and an ungated read to `info`.
   */
  strictPermissions?: boolean;
  /**
   * A `{ body: X }` wrapper where arc expects the schema itself (an action's `schema`, a route's
   * `body` slot) is read as an empty schema, so the endpoint accepts anything. Default: fails
   * `defineResource()`. `false` (or `ARC_STRICT_SCHEMAS=false`) downgrades it to a warning.
   */
  strictSchemas?: boolean;
  /**
   * Default `limit` value when the request omits `?limit=`. Default 20.
   * Surfaced at the resource level (rather than only via a custom
   * `queryParser`) so hosts can declare it inline next to the resource
   * shape. Threads into both the auto-built controller's QueryResolver
   * AND the OpenAPI listQuery schema.
   *
   * For "fetch all" reference data, prefer the `referenceData: true`
   * shorthand below — it pins this AND `maxLimit` AND aggressive cache
   * defaults in one declaration.
   */
  defaultLimit?: number;
  /**
   * URL-driven `limit` ceiling. Default 100. Requests with
   * `?limit=N` above this cap fail validation with a 400 that names
   * the cap (`Query parameter 'limit' must be <= 100 (got N)`,
   * `meta.cap: 100` on the wire envelope) — 2.17.0+ surfaces the cap
   * value programmatically so callers can self-correct.
   */
  maxLimit?: number;
  /**
   * How an offset list page counts its total. Default `'capped'`: the count stops at the kit's
   * ceiling (mongokit and pgkit: 10,000) and a total at the ceiling reads as a floor with
   * `totalIsEstimate: true`; the envelope keeps `page`, `total` and `pages`. `'exact'` counts
   * every matching row, `'none'` skips the count. `false` sends no strategy, so the kit's own
   * default decides (`configurePaginationDefaults` in mongokit). A kit without a capped count
   * counts exactly. Keyset pages never count.
   */
  countStrategy?: "capped" | "exact" | "none" | false;
  /**
   * Mark this resource as **reference data** — small, mostly-static rows
   * (currencies, countries, plans, credentials, pipeline stages) that
   * callers want to fetch all of at once and cache aggressively.
   *
   * Sets the following defaults (each only when the corresponding
   * narrower flag is not explicitly set, so this stays composable):
   *
   *   - `crud: { list: true, get: true }` — read-only surface (reference
   *     data is rarely mutated through the public API; mutate via
   *     migrations / admin tools).
   *   - `defaultLimit: 1000` — one request returns everything by default.
   *   - `maxLimit: 1000` — same cap so explicit `?limit=` requests
   *     don't have to know the resource is reference data.
   *   - `cache: { staleTime: 300, gcTime: 600 }` — 5 min fresh / 10 min
   *     GC window so reference data isn't refetched on every request
   *     (values are seconds per `ResourceCacheConfig`). No-op without
   *     `queryCachePlugin` — same contract as the manual `cache` field;
   *     a first-mount diagnostic fires when the plugin is missing.
   *
   * Pre-2.17.0 hosts achieved this by sprinkling `defaultLimit: 1000` +
   * a custom queryParser + a `cache:` block across every reference
   * resource. The shorthand collapses that to one flag.
   *
   * @example
   * ```ts
   * defineResource({
   *   name: 'credential-type',
   *   adapter,
   *   referenceData: true,
   * });
   * ```
   */
  referenceData?: boolean;
  /**
   * Shorthand for the "service resource" pattern: only custom routes (no auto-CRUD, no adapter,
   * no validation). Equivalent to `{ disableDefaultRoutes: true, skipValidation: true }`;
   * explicit settings win. The resource stays in the registry (route manifests, permission
   * matrix, docs); `skipRegistry: true` is the explicit opt-out.
   *
   * @example
   * ```ts
   * defineResource({
   *   name: 'health',
   *   customRoutesOnly: true,
   *   routes: [{ method: 'GET', path: '/ping', handler: () => ({ ok: true }) }],
   * });
   * ```
   */
  customRoutesOnly?: boolean;
  /**
   * Per-resource MCP opt-out.
   *
   * - omitted / `true` (default) — resource may be surfaced by `mcpPlugin`,
   *   subject to the plugin's `expose` / `include` / `exclude` selection.
   * - `false` — opt this resource OUT of MCP tool generation entirely.
   *   Always wins over the plugin's `expose` / `include` allowlist;
   *   keeps the opt-out colocated with the resource definition instead
   *   of in a host-side blocklist that drifts as resources are added.
   *
   * Use the local opt-out for resources that should never expose tools
   * (internal back-office, audit-trail readers, system-managed entities).
   * Use the plugin-level `expose`/`include` allowlist when the cut is
   * cross-cutting (only a handful of resources should be agent-callable
   * across the whole app).
   *
   * @example
   * ```ts
   * defineResource({ name: 'internal-job-log', mcp: false, ... });
   * // tools read `db_list`, `db_rotate_password`:
   * defineResource({ name: 'database', mcp: { name: 'db' }, ... });
   * ```
   */
  mcp?: boolean | ResourceMcpConfig;
  /** Internal: track applied presets */
  _appliedPresets?: string[];
  /** HTTP method for update routes. Default: 'PATCH' */
  updateMethod?: "PUT" | "PATCH" | "both";
  /**
   * Per-resource rate limiting. Requires `@fastify/rate-limit` to be
   * registered. Set to `false` to disable for this resource.
   */
  rateLimit?: RateLimitConfig | false;
  /** Idempotency-key fence for the built-in write routes. See `ResourceIdempotencyConfig`. */
  idempotency?: ResourceIdempotencyConfig;
  /**
   * HTTP caching for the built-in `list` / `get` routes: tags `<name>` and `<name>:<id>` are derived, and
   * the resource's CRUD events purge them. Requires `httpCachePlugin` (`@classytic/arc/http-cache`).
   */
  httpCache?: import("../../http-cache/policy/policy.types.js").ResourceHttpCacheConfig;
  /**
   * `GET /<resource>/facets?fields=a,b&<list filters>` → `{ a: [{ value, count }], … }`: counts
   * per value under the list's filter compilation, row policy and tenant scope, each field's
   * own filter excluded. A closed field list; needs a repository with `facetCounts`.
   */
  facets?: import("../../core/facets.js").ResourceFacetsConfig;
  /**
   * QueryCache configuration for this resource. Enables
   * stale-while-revalidate and auto-invalidation. Requires
   * `queryCachePlugin` to be registered.
   */
  cache?: ResourceCacheConfig;
  /**
   * Per-resource audit opt-in. When `auditPlugin` is registered with
   * `autoAudit: { perResource: true }`, only resources with this flag
   * are audited.
   *
   * The cleanest pattern for apps where most resources don't need
   * auditing — no growing exclude lists, no centralized allowlist to
   * maintain.
   *
   * - `true`: Audit create/update/delete on this resource
   * - `{ operations: ['delete'] }`: Audit only specific operations
   * - `false` or omit: Not audited (default)
   *
   * @example
   * ```ts
   * await fastify.register(auditPlugin, { autoAudit: { perResource: true } });
   * defineResource({ name: 'order', audit: true });
   * defineResource({ name: 'payment', audit: { operations: ['delete'] } });
   * ```
   */
  audit?: boolean | { operations?: ("create" | "update" | "delete")[] };
  /**
   * Per-record change timeline (2.22) — `history: true` adds
   * `GET /:prefix/:id/history`, serving this record's audit entries
   * (who/when/what-changed, newest first, `?limit=&offset=`). Implies
   * `audit: true` (the flag auto-enables it when unset) and requires
   * `auditPlugin` to be registered — the route answers 503 with
   * `history.audit_unavailable` otherwise.
   *
   * Change history exposes before/after snapshots, so the gate defaults
   * STRICTER than reads: the resource's `update` permission, falling back
   * to `get`, falling back to authenticated-only via the route's normal
   * auth. Override with the object form:
   *
   * ```ts
   * defineResource({ name: 'order', history: true });
   * defineResource({ name: 'payment', history: { permissions: requireRoles(['auditor']), limit: 100 } });
   * ```
   */
  history?: boolean | { permissions?: PermissionCheck; limit?: number };
  /**
   * Typed plugin-extension namespace — declarative per-resource config that
   * arc plugins read at request time. Empty by default; each installed
   * plugin augments {@link ResourceExtensions} with its own typed slice via
   * `declare module`. See {@link ResourceExtensions} for the full rationale
   * and the "React for backend" composition model.
   *
   * Threaded onto every generated route's Fastify `config` as
   * `config.arcExtensions`, so a plugin reads its slice via
   * `request.routeOptions.config.arcExtensions` without a resource lookup.
   *
   * @example
   * ```ts
   * defineResource({
   *   name: "payment",
   *   extensions: { encryption: { mode: "fields", fields: ["cardNumber"] } },
   * });
   * ```
   */
  extensions?: ResourceExtensions;
}
