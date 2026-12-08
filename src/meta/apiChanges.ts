/**
 * What arc deprecates and what it has removed, as data. One table feeds the
 * define-time refusal of removed config keys, the deprecation warnings, the
 * shipped `dist/agent-docs/deprecations.json` and any consumer gate.
 * `tests/meta/api-changes.test.ts` pins it to every `warnDeprecated` call site.
 */

/** Where a spelling lives: a resource config key, a route field, a preset route field, or an export/option. */
export type ArcApiScope = "resource" | "route" | "action" | "preset-route" | "export" | "option";

export interface ArcDeprecation {
  /** Stable id: `<scope>.<key>`, plus `:string` when only the string form is deprecated. */
  readonly id: string;
  readonly scope: ArcApiScope;
  /** The key, field or export name. */
  readonly key: string;
  /** Only this value shape is deprecated (`string` = a controller-method name). */
  readonly form?: "string";
  /** The `warnDeprecated` key printed at runtime. */
  readonly warnKey: string;
  readonly since: string;
  readonly replacement: string;
}

export interface ArcRemoval {
  readonly id: string;
  readonly scope: ArcApiScope;
  readonly key: string;
  readonly removedIn: string;
  readonly replacement: string;
}

const HANDLER_FIX =
  "a function `handler: (ctx) => controller.method(ctx)` (arc pipeline, MCP tool); " +
  "`rawHandler: (request, reply) => ...` only for streams, raw-body webhooks, files and redirects";

export const ARC_DEPRECATIONS = [
  {
    id: "resource.disableDefaultRoutes",
    scope: "resource",
    key: "disableDefaultRoutes",
    warnKey: "`disableDefaultRoutes`",
    since: "2.53.0",
    replacement: "`crud: false`",
  },
  {
    id: "resource.disabledRoutes",
    scope: "resource",
    key: "disabledRoutes",
    warnKey: "`disabledRoutes`",
    since: "2.53.0",
    replacement:
      "the `crud` allow-list: `disabledRoutes: ['delete']` becomes `crud: { list: true, get: true, create: true, update: true }`",
  },
  {
    id: "route.handler:string",
    scope: "route",
    key: "handler",
    form: "string",
    warnKey: "A string route `handler`",
    since: "2.53.0",
    replacement: HANDLER_FIX,
  },
  {
    id: "route.controllerMethod",
    scope: "route",
    key: "controllerMethod",
    warnKey: "Route `controllerMethod`",
    since: "2.53.0",
    replacement: HANDLER_FIX,
  },
  {
    id: "route.rawHandler:string",
    scope: "route",
    key: "rawHandler",
    form: "string",
    warnKey: "A string route `rawHandler`",
    since: "2.53.0",
    replacement:
      "the function: `rawHandler: (request, reply) => controller.method(request, reply)`",
  },
  {
    id: "preset-route.handler:string",
    scope: "preset-route",
    key: "handler",
    form: "string",
    warnKey: "A string `handler` on a preset route",
    since: "2.53.0",
    replacement: "`routes(permissions, controller)` returning `handler: controller.method`",
  },
  {
    id: "preset-route.controllerMethod",
    scope: "preset-route",
    key: "controllerMethod",
    warnKey: "`controllerMethod` on a preset route",
    since: "2.53.0",
    replacement: "`routes(permissions, controller)` returning `handler: controller.method`",
  },
  {
    id: "preset-route.rawHandler:string",
    scope: "preset-route",
    key: "rawHandler",
    form: "string",
    warnKey: "A string `rawHandler` on a preset route",
    since: "2.53.0",
    replacement: "`routes(permissions, controller)` returning a function `rawHandler`",
  },
  {
    id: "export.requestContext.getStore",
    scope: "export",
    key: "requestContext.getStore",
    warnKey: "`requestContext.getStore()`",
    since: "2.53.0",
    replacement: "`requestContext.get()`",
  },
  {
    id: "export.EventOutbox.relay",
    scope: "export",
    key: "EventOutbox.relay",
    warnKey: "`EventOutbox.relay()`",
    since: "2.53.0",
    replacement: "`(await outbox.relayBatch()).relayed`",
  },
  {
    id: "export.permissions.roles",
    scope: "export",
    key: "roles",
    warnKey: "`roles()` from @classytic/arc/permissions",
    since: "2.53.0",
    replacement: "`requireRoles(...)`",
  },
  {
    id: "export.permissions.permissions",
    scope: "export",
    key: "permissions",
    warnKey: "The `permissions` namespace export",
    since: "2.53.0",
    replacement: "the preset itself: `import { publicRead } from '@classytic/arc/permissions'`",
  },
  {
    id: "option.eventPlugin.wal",
    scope: "option",
    key: "eventPlugin.wal",
    warnKey: "The eventPlugin `wal` option",
    since: "2.53.0",
    replacement: "the outbox (`createOutboxModule` / `EventOutbox`)",
  },
  {
    id: "option.idempotencyPlugin.allowUnfencedCompletion",
    scope: "option",
    key: "idempotencyPlugin.allowUnfencedCompletion",
    warnKey: "The idempotencyPlugin `allowUnfencedCompletion` option",
    since: "2.53.0",
    replacement: "implement `setIfLocked` (atomic fenced completion) on the custom store",
  },
] as const satisfies readonly ArcDeprecation[];

export const ARC_REMOVALS = [
  {
    id: "resource.additionalRoutes",
    scope: "resource",
    key: "additionalRoutes",
    removedIn: "2.9.0",
    replacement: "`routes: RouteDefinition[]`",
  },
  {
    id: "resource.onRegister",
    scope: "resource",
    key: "onRegister",
    removedIn: "2.9.0",
    replacement: "`actions` or resource `hooks`",
  },
  {
    id: "resource.disableCrud",
    scope: "resource",
    key: "disableCrud",
    removedIn: "2.16.0",
    replacement: "`crud: false`",
  },
  {
    id: "resource.cascadeOnOrgDelete",
    scope: "resource",
    key: "cascadeOnOrgDelete",
    removedIn: "2.16.0",
    replacement: "`onTenantDelete` (the purge strategy declaration)",
  },
  {
    id: "route.raw",
    scope: "route",
    key: "raw",
    removedIn: "2.31.0",
    replacement:
      "move the function to `rawHandler` (Fastify-native) or leave it in `handler` (arc pipeline), and delete the flag",
  },
  {
    id: "route.wrapHandler",
    scope: "route",
    key: "wrapHandler",
    removedIn: "2.9.0",
    replacement: "a function `handler` (pipeline) or `rawHandler` (Fastify-native)",
  },
  {
    id: "export.createActionRouter",
    scope: "export",
    key: "createActionRouter",
    removedIn: "2.9.0",
    replacement: "`defineResource({ actions: { ... } })`",
  },
  {
    id: "export.mcpPlugin.include",
    scope: "option",
    key: "mcpPlugin.include",
    removedIn: "2.30.0",
    replacement: "`expose` (the same default-deny allow-list)",
  },
] as const satisfies readonly ArcRemoval[];

export type ArcDeprecationId = (typeof ARC_DEPRECATIONS)[number]["id"];
export type ArcRemovalId = (typeof ARC_REMOVALS)[number]["id"];

/** The deprecation row for `id`. */
export function arcDeprecation(id: ArcDeprecationId): ArcDeprecation {
  return ARC_DEPRECATIONS.find((d) => d.id === id) as ArcDeprecation;
}

/** Removed spellings for one scope, by key. */
export function removalsFor(scope: ArcApiScope): ReadonlyMap<string, ArcRemoval> {
  return new Map(ARC_REMOVALS.filter((r) => r.scope === scope).map((r) => [r.key, r]));
}
