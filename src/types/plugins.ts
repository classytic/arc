/**
 * Plugin Option Types — graceful shutdown, request id, health,
 * introspection, CRUD router options.
 */

import type { RouteHandlerMethod } from "fastify";
import "./base.js";
import type {
  CrudRouteKey,
  CrudSchemas,
  MiddlewareConfig,
  RateLimitConfig,
  ResourceExtensions,
  ResourcePermissions,
  RouteDefinition,
  RouteSchemaOptions,
} from "./resource/index.js";

export interface GracefulShutdownOptions {
  timeout?: number;
  onShutdown?: () => Promise<void> | void;
  signals?: NodeJS.Signals[];
  logEvents?: boolean;
  /** Lame-duck window (ms) between failing readiness and closing. Default 0. */
  drainDelayMs?: number;
}

export interface RequestIdOptions {
  headerName?: string;
  generator?: () => string;
}

export interface HealthOptions {
  path?: string;
  check?: () => Promise<unknown>;
}

/**
 * @deprecated Use `HealthCheck` from `@classytic/arc/plugins` — this name now aliases it (the
 * readiness check shape `arcPlugins.health.checks` and module `healthChecks` accept). The old
 * `{ healthy, timestamp }` result shape matched nothing arc accepts. Removed in a later minor.
 */
export type HealthCheck = import("../plugins/health.js").HealthCheck;

export interface IntrospectionPluginOptions {
  path?: string;
  prefix?: string;
  enabled?: boolean;
  authRoles?: string[];
}

export interface CrudRouterOptions {
  /** Route prefix */
  prefix?: string;
  /** Permission checks for CRUD operations */
  permissions?: ResourcePermissions;
  /** OpenAPI tag for grouping routes */
  tag?: string;
  /** JSON schemas for CRUD operations */
  schemas?: Partial<CrudSchemas>;
  /** The slots as the resource declared them (zod), for the rules `schemas` cannot carry. */
  declaredSchemas?: Partial<CrudSchemas>;
  /** Middlewares for each CRUD operation */
  middlewares?: MiddlewareConfig;
  /** Custom routes (from presets or user-defined) */
  routes?: readonly RouteDefinition[];
  /** Disable all default CRUD routes */
  disableDefaultRoutes?: boolean;
  /** Disable specific CRUD routes */
  disabledRoutes?: CrudRouteKey[];
  /** Functional pipeline (guard/transform/intercept) */
  pipe?: import("../pipeline/types.js").PipelineConfig;
  /** Resource name for lifecycle hooks */
  resourceName?: string;
  /** Schema generation options */
  schemaOptions?: RouteSchemaOptions;
  /** Field-level permissions (visibility, writability per role) */
  fields?: import("../permissions/fields.js").FieldPermissionMap;
  /**
   * Policy for handling fields the caller lacks write permission for.
   * Auto-CRUD reads this via `BodySanitizer`; custom routes' field-write
   * preHandler honors the same setting. Default: `'reject'` — silent
   * stripping hides misconfigurations and real attacks.
   */
  onFieldWriteDenied?: "reject" | "strip";
  /** HTTP method for update routes. Default: 'PATCH' */
  updateMethod?: "PUT" | "PATCH" | "both";
  /**
   * Per-resource rate limiting. Requires `@fastify/rate-limit` to be
   * registered. Set to `false` to disable for this resource.
   */
  rateLimit?: RateLimitConfig | false;
  /** Idempotency-key fence for the built-in write routes. */
  idempotency?: import("./resource/index.js").ResourceIdempotencyConfig;
  /** HTTP caching for the built-in list/get routes. */
  httpCache?: import("../http-cache/policy/policy.types.js").ResourceHttpCacheConfig;
  /** `GET /facets` under the list route's permission; see `ResourceConfig.facets`. */
  facets?: import("../core/facets.js").ResourceFacetsConfig;
  /** PreHandler guards applied to every route (CRUD + custom + preset). */
  routeGuards?: RouteHandlerMethod[];
  /**
   * Resource's bound `idField` (`_id`, `slug`, `reportId`, …). Surfaces on
   * `req.arc.idField` for every CRUD route so handlers + middleware can
   * compose `findOne` filters via `getEntityQuery(req)` without
   * re-reading resource config. Defaults to `_id`.
   */
  idField?: string;
  /**
   * Resource-level plugin extensions (`defineResource({ extensions })`).
   * Stamped onto every registered route's Fastify `config.arcExtensions`
   * so request-time plugins (encryption, …) read their typed slice without
   * re-resolving which resource a route belongs to. See `ResourceExtensions`.
   */
  extensions?: ResourceExtensions;
}
