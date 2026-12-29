/**
 * Action router — many state transitions behind one `POST /:id/action`,
 * discriminated by `body.action`, instead of a route per verb.
 *
 * Actions share every cross-cutting concern with `createCrudRouter` through
 * `routerShared` — field masking, auth/permission middleware, pipeline,
 * `arcDecorator`, idempotency, rate limits — so divergence between CRUD and
 * actions is a build-time type mismatch, not a silent runtime hole. Responses
 * go through `sendControllerResponse`, so field rules apply identically.
 *
 * @example
 * ```typescript
 * createActionRouter(fastify, {
 *   resourceName: 'transfer',
 *   actions: { approve: (id, _d, req) => svc.approve(id, req.user) },
 *   actionPermissions: { approve: requireRoles(['admin']) },
 * });
 * ```
 */

import type { FastifyReply, FastifyRequest, FastifySchema, RouteHandlerMethod } from "fastify";

/**
 * Local projection of `request.validationError` — Fastify types this as
 * `Error & { validation: any }` so we narrow at the use-site rather than
 * pulling AJV's `ErrorObject` type into a runtime-optional dependency.
 */
interface FastifyValidationError extends Error {
  validation?: ReadonlyArray<{
    keyword?: string;
    instancePath?: string;
    schemaPath?: string;
    params?: Record<string, unknown>;
    message?: string;
  }>;
}

import { DEFAULT_ID_FIELD } from "../constants.js";
import type { FieldPermissionMap } from "../permissions/fields.js";
import type { PermissionCheck } from "../permissions/types.js";
import type { PipelineConfig } from "../pipeline/types.js";
import type {
  FastifyWithDecorators,
  IControllerResponse,
  RateLimitConfig,
  RequestWithExtras,
  ResourceExtensions,
  RouteSchemaOptions,
} from "../types/index.js";
import { createError, NotFoundError, ValidationError } from "../utils/errors.js";
import type { ActionTargetCheck } from "./entityHelpers.js";
import { sendControllerResponse } from "./fastifyAdapter.js";
import {
  buildActionPermissionMw,
  buildActionPipelineHandler,
  buildArcDecorator,
  buildAuthMiddlewareForPermissions,
  buildRateLimitConfig,
  buildRouteConfig,
  buildRouteHooks,
  resolvePipelineSteps,
  resolveRouterPluginMw,
  routeHookOptions,
  selectPluginMw,
  tryRegisterRoute,
} from "./routerShared.js";
import { actionSchemaIR, schemaIRToJsonSchemaBranch } from "./schemaIR.js";

// ============================================================================
// Types
// ============================================================================

/**
 * Action handler.
 *
 * @param id   - Resource ID (route param)
 * @param data - Request body with the `action` discriminator stripped
 * @param req  - Full Fastify request (user, scope, headers, policy filters)
 * @returns    - Raw result, wrapped by the router into an `IControllerResponse`
 *               and sent through `sendControllerResponse` (so field masking
 *               applies).
 */
export type ActionHandler<TData = Record<string, unknown>, TResult = unknown> = (
  id: string,
  data: TData,
  req: RequestWithExtras,
) => Promise<TResult>;

/**
 * Action router configuration.
 *
 * `resourceName`, `fields`, `permissions`, `routeGuards`, and `pipeline`
 * are threaded through from `defineResource` so action routes share the
 * resource's cross-cutting wiring. Direct `createActionRouter` callers
 * can still omit them — the router falls back to sensible defaults.
 */
export interface ActionRouterConfig {
  /** OpenAPI tag for grouping routes */
  readonly tag?: string;

  /** Logical resource name for `req.arc` and permission contexts */
  readonly resourceName?: string;

  /** Action handlers map */
  readonly actions: Record<string, ActionHandler>;

  /** Per-action permission checks */
  readonly actionPermissions?: Record<string, PermissionCheck>;

  /**
   * Per-action body schema. Accepted shapes:
   *
   * 1. Full JSON Schema with `type: 'object'`, `properties`, `required`
   * 2. Zod v4 schema — auto-converted via `z.toJSONSchema()`
   *
   * Compiled into a single `oneOf` discriminator body schema so AJV
   * validates action-specific required fields at the HTTP layer.
   *
   * @example
   * ```ts
   * actionSchemas: {
   *   dispatch: {
   *     type: 'object',
   *     properties: { carrier: { type: 'string' } },
   *     required: ['carrier'],
   *   },
   * }
   * ```
   */
  readonly actionSchemas?: Record<string, Record<string, unknown>>;

  /** Global permission applied when no per-action check is declared */
  readonly globalAuth?: PermissionCheck;

  /** Custom error shaper for action-handler throws */
  readonly onError?: (
    error: Error,
    action: string,
    id: string,
  ) => { statusCode: number; error: string; code?: string };

  /** Field-level permissions for response masking (threaded from resource.fields) */
  readonly fields?: FieldPermissionMap;

  /** Schema options for `req.arc` (used by hook system + body sanitizer) */
  readonly schemaOptions?: RouteSchemaOptions;

  /**
   * Resource's configured `idField` (e.g. `_id`, `slug`, `reportId`).
   * Surfaced on `req.arc.idField` inside every action handler so the
   * handler can compose a correct lookup query without re-reading
   * resource config. Defaults to `_id` when omitted.
   *
   * Pair with `getEntityQuery(req)` from `@classytic/arc/scope` for the
   * idiomatic `Model.findOne(getEntityQuery(req))` shape.
   */
  readonly idField?: string;

  /** Resource-level permissions (for `req.arc.permissions`) */
  readonly permissions?: Record<string, PermissionCheck>;

  /** Route guards (applied to the action endpoint — after auth, before handler) */
  readonly routeGuards?: RouteHandlerMethod[];
  /** Preset tenant preparation runs before loading an action target. */
  readonly tenantMiddlewares?: RouteHandlerMethod[];

  /** Pipeline config — steps keyed by action name run around the handler */
  readonly pipeline?: PipelineConfig;

  /** Rate limit override (per-route Fastify config) */
  readonly rateLimit?: RateLimitConfig | false;

  /**
   * Resource-level plugin extensions (`defineResource({ extensions })`),
   * stamped onto the action route's `config.arcExtensions` so request-time
   * plugins (encryption, …) read their typed slice — same wiring CRUD +
   * custom routes get. See `ResourceExtensions`.
   */
  readonly extensions?: ResourceExtensions;

  /**
   * Names of actions that should mount at the resource root
   * (`POST /<prefix>/action`) instead of `POST /<prefix>/:id/action`.
   *
   * Use for actions that don't operate on an existing entity:
   *   - `propose` (creates a new entity from `body`)
   *   - `search` (returns rows for a query)
   *   - `bulk` (operates on a filter, not a single id)
   *
   * The handler still receives `(id, data, req)` for signature parity,
   * but `id` is `""` (the empty string) since no id-path-param exists.
   * Each action name appears in EITHER the id-bound enum OR the id-less
   * enum — the same action can't mount under both paths.
   *
   * Defaults to `[]` (all actions are id-bound — pre-2.15.5 behaviour).
   */
  readonly idLessActionNames?: readonly string[];

  /**
   * Authorizes an id-bound action's TARGET: `true` iff the caller could read that row
   * (`GET /:id`'s id + tenant + row-policy filter). Absent = no fence (a resource with no
   * row scope). `defineResource` builds it from the controller.
   */
  readonly isTargetVisible?: (id: string, req: FastifyRequest) => Promise<boolean>;

  /**
   * The same fence, also returning the row it read; the router hands that row to the handler
   * (`getActionTarget(req)`). Wins over `isTargetVisible` when both are set.
   */
  readonly loadTarget?: (id: string, req: FastifyRequest) => Promise<ActionTargetCheck>;

  /** Id-bound actions whose handler authorizes its own target (`target: { scope: 'handler' }`). */
  readonly handlerScopedActionNames?: readonly string[];

  /** Actions whose call requires an idempotency key (`idempotency: { required: true }`). */
  readonly idempotentActionNames?: readonly string[];

  /** Actions that deduplicate themselves (`dedup: 'handler'`) -> their owner. */
  readonly handlerDedupOwners?: Readonly<Record<string, string>>;

  /**
   * Write `audit.custom(resource, id, action)` after every successful action, with the actor
   * from the request's validated scope. Set by `defineResource` from the resource's `audit` flag.
   */
  readonly auditActions?: boolean;
}

/**
 * Record a successful action. The actor and organization come from the request's
 * validated scope (`auditContext`); a failed write is logged, never turned into a 500
 * after the action has already happened.
 */
async function auditAction(
  req: FastifyRequest,
  resource: string,
  id: string,
  action: string,
): Promise<void> {
  const audit = (
    req.server as { audit?: { custom?: (...args: never[]) => Promise<void>; _noop?: boolean } }
  ).audit;
  if (!audit?.custom || audit._noop === true) return;
  try {
    await (audit as import("../audit/auditPlugin.js").AuditLogger).custom(
      resource,
      id,
      action,
      { ...(req.auditMetadata ?? {}) },
      req.auditContext,
    );
  } catch (err) {
    req.log.error({ err, resource, id, action }, "[arc] action audit write failed");
  }
}

// ============================================================================
// Main entry point
// ============================================================================

/**
 * Register the unified action endpoint: `POST /:id/action`.
 *
 * Shares every lifecycle primitive with the CRUD router — the preHandler
 * chain, the arc decorator, idempotency, rate-limit, and the response
 * shaper. The only thing that stays local is the dynamic permission check
 * (keyed by `body.action` at request time).
 */
export function createActionRouter(
  fastify: FastifyWithDecorators,
  config: ActionRouterConfig,
): void {
  const {
    tag,
    resourceName = tag ?? "action",
    actions,
    actionPermissions = {},
    actionSchemas = {},
    globalAuth,
    onError,
    fields: fieldPermissions,
    schemaOptions,
    idField = DEFAULT_ID_FIELD,
    permissions: resourcePermissions,
    routeGuards = [],
    tenantMiddlewares = [],
    pipeline,
    rateLimit,
    idLessActionNames = [],
    extensions,
    isTargetVisible,
    loadTarget,
    handlerScopedActionNames = [],
    idempotentActionNames = [],
    handlerDedupOwners = {},
    auditActions = false,
  } = config;
  const handlerScoped = new Set(handlerScopedActionNames);

  const allActionNames = Object.keys(actions);

  if (allActionNames.length === 0) {
    fastify.log.warn("[createActionRouter] No actions defined, skipping route creation");
    return;
  }

  // 2.15.5 — partition actions into id-bound and id-less groups so each
  // mount point only advertises (and validates against) its own subset.
  // Same action name can't appear in both — `idLessActionNames` is the
  // single source of truth coming from `normalizeActionsToRouterConfig`.
  const idLessSet = new Set(idLessActionNames);
  const idBoundActionNames = allActionNames.filter((name) => !idLessSet.has(name));
  const idLessActions = allActionNames.filter((name) => idLessSet.has(name));

  // A typo in `idLessActionNames` would silently leave the action mounted
  // at `/:id/action` (the default branch) and have the developer chasing a
  // phantom routing bug — throw at boot instead.
  for (const name of idLessActionNames) {
    if (!Object.hasOwn(actions, name)) {
      throw new Error(
        `[Arc/Actions] Resource '${resourceName}': idLess action '${name}' is not declared ` +
          `in the actions map. Valid actions: ${allActionNames.join(", ")}.`,
      );
    }
  }

  // Arc metadata decorator — same wiring that CRUD uses, so
  // `sendControllerResponse` can read `req.arc.fields` for field masking.
  const arcDecorator = buildArcDecorator({
    resourceName,
    schemaOptions,
    permissions: resourcePermissions,
    hooks: fastify.arc?.hooks,
    events: fastify.events,
    fields: fieldPermissions,
    // Frozen here — pre-allocated once per resource, every request reads
    // `req.arc.idField` for free. Per-request `entityId` is layered on
    // top inside the action handler below.
    idField,
  });

  // Cache/idempotency middlewares — same decorator lookup as CRUD.
  // Shared across both mount points; the dispatch surface is identical.
  const pluginMw = resolveRouterPluginMw(fastify, /* resourceHasQueryCache */ false);

  // Per-action pipeline pre-wrapping — actions share the pipeline config
  // with CRUD ops (keyed by action name). `buildActionPipelineHandler`
  // always returns `Promise<IControllerResponse<unknown>>`, so pipeline
  // failures preserve `status`/`meta`/`details`/`error` on the way to the
  // client. Built ONCE for every action; both mounts pull from the same map.
  type WrappedActionHandler = (
    id: string,
    data: Record<string, unknown>,
    req: RequestWithExtras,
  ) => Promise<IControllerResponse<unknown>>;
  const wrappedHandlers = new Map<string, WrappedActionHandler>();
  for (const [name, handler] of Object.entries(actions)) {
    const steps = resolvePipelineSteps(pipeline, name);
    wrappedHandlers.set(
      name,
      buildActionPipelineHandler(
        handler as (
          id: string,
          data: Record<string, unknown>,
          req: RequestWithExtras,
        ) => Promise<unknown>,
        steps,
        name,
        resourceName,
      ),
    );
  }

  const rateLimitConfig = buildRateLimitConfig(rateLimit);

  /**
   * Register one action mount point. Called once per mount (id-bound and/or
   * id-less). Each mount has its OWN AJV `oneOf` body schema filtered to
   * just `actionSubset` so the mount-point boundary is also a contract
   * boundary: hitting `POST /<prefix>/action` with an id-bound action name
   * fails at AJV (the discriminator enum excludes it) — and the
   * formatter's "wrong mount" message points the caller at the right URL.
   */
  const registerActionRoute = (mountOpts: {
    readonly urlPath: "/:id/action" | "/action";
    readonly actionSubset: readonly string[];
    readonly hasId: boolean;
  }): void => {
    const { urlPath, actionSubset, hasId } = mountOpts;
    if (actionSubset.length === 0) return;

    const subsetSet = new Set(actionSubset);

    // Auth — pick the decorator for THIS mount's actions only. Mixed
    // public/protected uses `optionalAuthenticate` so public actions don't
    // 401 on missing tokens; the per-action permission gate still fails
    // closed for protected actions when `req.user` is null.
    //
    // `globalAuth` is only the fallback for actions without a per-action
    // check — applied via `??`. An action whose per-action permission is
    // `undefined` AND has no `globalAuth` fallback stays `undefined` in
    // the resolved array — that's "public by omission" to
    // `buildAuthMiddlewareForPermissions`. Filtering undefineds out would
    // silently break mixed omitted-public + protected endpoints.
    const perActionPermissions: Array<PermissionCheck | undefined> = actionSubset.map(
      (name) => actionPermissions[name] ?? globalAuth,
    );
    const authMw = buildAuthMiddlewareForPermissions(fastify, perActionPermissions);

    // Dynamic permission gate — evaluates from `body.action` in the
    // canonical `permissionMw` slot, so `_policyFilters` / `request.scope`
    // set by the permission result are visible to plugin mw and route
    // guards that run AFTER it. Permission map is filtered to the subset.
    const subsetPermissions: Record<string, PermissionCheck> = {};
    for (const name of actionSubset) {
      const perm = actionPermissions[name];
      if (perm) subsetPermissions[name] = perm;
    }
    const permissionMw = buildActionPermissionMw(
      actionSubset,
      subsetPermissions,
      globalAuth,
      resourceName,
    );

    // Filtered body schema: a cross-mount call (id-bound name on `/action`, id-less
    // name on `/:id/action`) fails the discriminator and the dispatch check names the mount.
    const subsetSchemas: Record<string, Record<string, unknown>> = {};
    for (const name of actionSubset) {
      if (actionSchemas[name]) subsetSchemas[name] = actionSchemas[name];
    }
    const bodySchema = buildActionBodySchema(actionSubset, subsetSchemas);
    const actionDefaults = collectActionDefaults(actionSubset, subsetSchemas);

    // Before AJV (so the filled value is validated too, as `useDefaults` would):
    // only the SUBMITTED action's defaults, only for fields the caller left out.
    const applyActionDefaults = async (req: FastifyRequest): Promise<void> => {
      const body = req.body as Record<string, unknown> | null | undefined;
      if (!body || typeof body !== "object" || Array.isArray(body)) return;
      const entries = typeof body.action === "string" ? actionDefaults.get(body.action) : undefined;
      if (!entries) return;
      for (const [key, value] of entries) {
        if (body[key] === undefined) {
          body[key] = typeof value === "object" && value !== null ? structuredClone(value) : value;
        }
      }
    };

    const routeSchema: Record<string, unknown> = {
      tags: tag ? [tag] : undefined,
      summary: `Perform action (${actionSubset.join("/")})`,
      description: buildActionDescription(
        Object.fromEntries(
          actionSubset.map((name) => [name, actions[name] as ActionHandler]),
        ) as Record<string, ActionHandler>,
        subsetPermissions,
      ),
      body: bodySchema,
      // No response schema — action handlers return dynamic shapes that
      // can't be described with a single JSON Schema. Fastify falls back
      // to JSON.stringify, which honours toJSON() on documents.
    };
    if (hasId) {
      routeSchema.params = {
        type: "object",
        properties: { id: { type: "string", description: "Resource ID" } },
        required: ["id"],
      };
    }

    // Dispatch check — BEFORE the permission gate: an unknown or wrong-mount action
    // names no schema, and the permission gate cannot resolve a check without one.
    const actionDispatchCheck: RouteHandlerMethod = async (req, _reply) => {
      if (!(req as { validationError?: FastifyValidationError }).validationError) return;
      const body = req.body as { action?: unknown } | undefined;
      const submitted = typeof body?.action === "string" ? body.action : undefined;
      if (submitted && subsetSet.has(submitted)) return;
      const wrongMount = submitted && allActionNames.includes(submitted) ? submitted : undefined;
      const otherMount = hasId ? "/action" : "/:id/action";
      const message = wrongMount
        ? `Action '${wrongMount}' on '${resourceName}' is mounted at 'POST ${otherMount}', not 'POST ${urlPath}'`
        : submitted
          ? `Unknown action '${submitted}' on '${resourceName}'. Valid at 'POST ${urlPath}': ${actionSubset.join(", ")}`
          : `Missing 'action' field on '${resourceName}'. Valid at 'POST ${urlPath}': ${actionSubset.join(", ")}`;
      throw createError(400, message, {
        code: "arc.invalid_action",
        validActions: actionSubset,
        mount: urlPath,
        ...(submitted ? { submitted } : {}),
        ...(wrongMount ? { mountedAt: otherMount } : {}),
      });
    };

    // AFTER the permission gate: AJV reports a failing `oneOf` branch for EVERY action,
    // so keep only the submitted action's branch (`/oneOf/<idx>/`) before rethrowing.
    const actionValidationFormatter: RouteHandlerMethod = async (req, _reply) => {
      const validationError = (req as { validationError?: FastifyValidationError }).validationError;
      if (!validationError) return;
      const submitted = (req.body as { action: string }).action;
      const branchPath = `/oneOf/${actionSubset.indexOf(submitted)}/`;
      const ajvErrors = validationError.validation ?? [];
      const scoped = ajvErrors.filter(
        (e) =>
          e.keyword !== "oneOf" &&
          (e.schemaPath?.includes(branchPath) || !e.schemaPath?.includes("/oneOf/")),
      );
      const useErrors = scoped.length > 0 ? scoped : ajvErrors;

      const scopedError = new Error(
        `Validation failed for action '${submitted}' on '${resourceName}'`,
      ) as Error & {
        statusCode: number;
        code: string;
        validation: typeof useErrors;
        validationContext: string;
        meta: { action: string };
      };
      scopedError.statusCode = 400;
      scopedError.code = "arc.validation_error";
      scopedError.validation = useErrors;
      scopedError.validationContext = "body";
      scopedError.meta = { action: submitted };
      throw scopedError;
    };

    const requiredActions = actionSubset.filter((name) => idempotentActionNames.includes(name));
    const handlerDedup = Object.fromEntries(
      requiredActions.flatMap((name) => {
        const owner = handlerDedupOwners[name];
        return owner === undefined ? [] : [[name, owner] as const];
      }),
    );

    const hooks = buildRouteHooks({
      arcDecorator,
      authMw,
      prePermission: actionDispatchCheck,
      permissionMw,
      validationFormatter: actionValidationFormatter,
      pluginMw: selectPluginMw("POST", pluginMw),
      routeGuards,
      customMws: tenantMiddlewares,
    });

    tryRegisterRoute(
      fastify,
      {
        method: "POST",
        url: urlPath,
        schema: routeSchema as FastifySchema,
        ...(actionDefaults.size > 0 ? { preValidation: [applyActionDefaults] } : {}),
        ...routeHookOptions(hooks),
        ...buildRouteConfig(
          rateLimitConfig,
          extensions,
          undefined,
          requiredActions.length > 0
            ? {
                requiredActions,
                ...(Object.keys(handlerDedup).length > 0 ? { handlerDedup } : {}),
              }
            : undefined,
        ),
        handler: async (req: FastifyRequest, reply: FastifyReply) => {
          const { action, ...data } = req.body as { action: string; [key: string]: unknown };
          // For id-less mounts there's no `:id` param — pass empty string.
          // Handlers declared with `id: false` are documented to receive `""`.
          const id = hasId ? (req.params as { id: string }).id : "";

          // Layer per-request entity handle on top of the frozen resource
          // meta (`idField` rides on the meta set once by `buildArcDecorator`).
          // Skip for id-less routes — `entityId: ""` is useless and
          // `getEntityQuery(req)` callers shouldn't see it.
          if (hasId) {
            const reqWithExtras = req as RequestWithExtras;
            reqWithExtras.arc = {
              ...(reqWithExtras.arc ?? {}),
              entityId: id,
            };
          }

          // `buildActionPermissionMw` has rejected invalid actions / denied
          // permissions before we get here. The defensive fallback stays for
          // hosts that bypass the preHandler chain (internal invocation).
          const handler = wrappedHandlers.get(action);
          if (!handler) {
            throw createError(
              400,
              `Invalid action '${action}'. Valid actions: ${actionSubset.join(", ")}`,
              { validActions: actionSubset },
            );
          }

          if (hasId && (loadTarget || isTargetVisible) && !handlerScoped.has(action)) {
            const target = loadTarget
              ? await loadTarget(id, req)
              : {
                  visible: await (isTargetVisible as NonNullable<typeof isTargetVisible>)(id, req),
                };
            if (!target.visible) throw new NotFoundError(resourceName);
            if (target.doc !== undefined) {
              const reqWithExtras = req as RequestWithExtras;
              reqWithExtras.arc = { ...(reqWithExtras.arc ?? {}), actionTarget: target.doc };
            }
          }

          try {
            const response = await handler(id, data, req as RequestWithExtras);
            if (auditActions && (response.status ?? 200) < 400) {
              await auditAction(req, resourceName, id, action);
            }
            sendControllerResponse(reply, response, req);
            // Return the reply (not the void result) so Fastify treats the
            // response as owned and doesn't race an async serialization hook
            // — same contract as `createFastifyHandler`. Without this, an
            // async `preSerialization` (payload encryption) flushes an empty
            // body first → ERR_HTTP_HEADERS_SENT.
            return reply;
          } catch (error) {
            if (onError) {
              const { statusCode, error: errorMsg, code } = onError(error as Error, action, id);
              throw createError(statusCode, errorMsg, code ? { code } : undefined);
            }

            // A schema refusal inside the handler is the caller's input, not a server fault.
            const validation = zodIssues(error);
            if (validation) throw new ValidationError(`Invalid '${action}' payload`, validation);

            // Rethrown untouched: the app error handler classifies it exactly as for a CRUD or
            // custom route (errorMappers, details, 5xx redaction). Pinned in
            // tests/core/action-error-mapping.test.ts.
            throw error;
          }
        },
      },
      { resourceName, op: `action${urlPath}` },
    );

    fastify.log.debug(
      { actions: actionSubset, mount: urlPath, tag, resourceName },
      "[createActionRouter] Registered action endpoint",
    );
  };

  // Two mounts for two intents. Id-bound is the legacy default; id-less
  // light up when the resource declares `id: false` actions.
  registerActionRoute({
    urlPath: "/:id/action",
    actionSubset: idBoundActionNames,
    hasId: true,
  });
  registerActionRoute({
    urlPath: "/action",
    actionSubset: idLessActions,
    hasId: false,
  });
}

// ============================================================================
// Body schema construction
// ============================================================================

/**
 * Discriminated body schema for the unified action endpoint: a top-level
 * `action` enum plus a `oneOf` branch per action, each branch pinning
 * `action: { const }` and carrying its own `required`.
 *
 * EVERY BRANCH LISTS THE FULL PROPERTY UNION — the non-obvious part. AJV's
 * `removeAdditional` (Fastify's default strips) strips a field during a
 * branch's evaluation when that branch's `properties` omits it, EVEN IF
 * another branch would have allowed it. The strip mutates the body before
 * `oneOf` finishes discriminating, so the winning branch receives a body that
 * has already lost fields: `POST { action: 'hold', amount, reason }` arrived at
 * the handler as `{ action: 'hold' }`. Listing every action's properties on
 * every branch makes each walk see every field as its own, so nothing is
 * stripped; `required` stays per-action, so dispatch still gates correctly.
 *
 * Arc compiles this route with its own validator (`removeAdditional: false`, see
 * `./routeValidator.ts`), whatever the host's AJV says — so per-branch
 * `additionalProperties: false` rejects unknown fields on every host. The full
 * property union stays because a host-supplied `validatorCompiler` may still strip.
 *
 * NO `default` ANYWHERE AJV WOULD APPLY IT. AJV `useDefaults` ignores defaults
 * inside `oneOf` and applies top-level ones to EVERY body, so a top-level
 * `default` wrote one action's default into every other action's body (a strict
 * action then refused its own valid input). The top level and the branches
 * carry no `default`; the router applies the submitted action's own defaults
 * (`collectActionDefaults`). `keepDefaults` (OpenAPI only) keeps each action's
 * defaults on its own branch, for docs.
 *
 * ARC OWNS `action`. An action schema that declares it (a contracts
 * discriminated-union branch) is read through `actionSchemaIR`, which drops
 * it, so the top-level enum and each branch's `const` stay arc's.
 *
 * Pinned by `tests/core/action-discriminator-strip.test.ts`,
 * `action-strict-schema-parity.test.ts`, `action-default-isolation.test.ts`
 * and `action-schema-declares-discriminator.test.ts`.
 * Exported so OpenAPI and MCP tool generation reuse one shape.
 */
export function buildActionBodySchema(
  actionEnum: readonly string[],
  actionSchemas: Record<string, Record<string, unknown>> = {},
  options: { readonly keepDefaults?: boolean } = {},
): Record<string, unknown> {
  // First pass: normalize every action's IR and accumulate the property
  // union. Two actions MAY declare one field name with different shapes
  // (`return.lines` vs `write-off.lines`): the colliding key goes to the TOP
  // level unconstrained, because top-level `properties` validate EVERY action
  // — last-declaration-wins there made one action's schema reject another's
  // valid body. Each branch still validates its own declaration.
  const unionProperties: Record<string, Record<string, unknown>> = {};
  const conflicting = new Set<string>();
  const irs: Array<{ name: string; ir: ReturnType<typeof actionSchemaIR> }> = [];
  // Every branch's `#/definitions/<id>` resolves against the body root, so the root carries them all.
  const definitions: Record<string, Record<string, unknown>> = {};

  for (const actionName of actionEnum) {
    // Normalize each action's schema through the shared IR ([./schemaIR.ts])
    // so HTTP (this file) and MCP ([../integrations/mcp/action-tools.ts])
    // read the same representation. `additionalProperties` carries through
    // verbatim — authors who declare `additionalProperties: false` in their
    // action `schema` get strict AJV rejection of unknown fields AND strict
    // MCP rejection in a single declaration.
    const ir = actionSchemaIR(actionSchemas[actionName]);
    irs.push({ name: actionName, ir });
    for (const [id, def] of Object.entries(ir.definitions ?? {})) {
      const prior = definitions[id];
      if (prior !== undefined && JSON.stringify(prior) !== JSON.stringify(def)) {
        throw new Error(
          `[arc] action "${actionName}": two different schemas are registered with the id "${id}". ` +
            "Give each schema its own `.meta({ id })`.",
        );
      }
      definitions[id] = def;
    }
    for (const [key, val] of Object.entries(ir.properties)) {
      const prior = unionProperties[key];
      if (prior !== undefined && JSON.stringify(prior) !== JSON.stringify(val))
        conflicting.add(key);
      unionProperties[key] = val;
    }
  }
  const topLevelProperties: Record<string, Record<string, unknown>> = {};
  for (const [key, val] of Object.entries(unionProperties)) {
    topLevelProperties[key] = conflicting.has(key) ? {} : withoutDefault(val);
  }

  // Second pass: emit each branch with the full union baked into its
  // `properties` (action discriminator is overridden per-branch). This is
  // the load-bearing part — see the JSDoc above.
  const branches: Array<Record<string, unknown>> = [];
  for (const { name, ir } of irs) {
    branches.push(
      schemaIRToJsonSchemaBranch(
        // Synthetic IR: branch keeps its own `required` + `additionalProperties`
        // but its `properties` is the full union.
        { ...ir, properties: { ...topLevelProperties, ...ir.properties } },
        {
          properties: { action: { type: "string", const: name } },
          required: ["action"],
        },
        options.keepDefaults === true,
      ),
    );
  }

  return {
    type: "object",
    required: ["action"],
    properties: {
      action: { type: "string", enum: [...actionEnum] },
      ...topLevelProperties,
    },
    oneOf: branches,
    ...(Object.keys(definitions).length > 0 ? { definitions } : {}),
  };
}

function withoutDefault(prop: Record<string, unknown>): Record<string, unknown> {
  if (!("default" in prop)) return prop;
  const { default: _dropped, ...rest } = prop;
  return rest;
}

/**
 * Each action's own top-level `default`s, keyed by action name. The router
 * fills the submitted action's missing fields from this before validation,
 * so a default reaches only the action that declared it.
 */
export function collectActionDefaults(
  actionEnum: readonly string[],
  actionSchemas: Record<string, Record<string, unknown>> = {},
): Map<string, ReadonlyArray<readonly [string, unknown]>> {
  const defaults = new Map<string, ReadonlyArray<readonly [string, unknown]>>();
  for (const name of actionEnum) {
    const entries = Object.entries(actionSchemaIR(actionSchemas[name]).properties)
      .filter(([, prop]) => typeof prop === "object" && prop !== null && "default" in prop)
      .map(([key, prop]) => [key, prop.default] as const);
    if (entries.length > 0) defaults.set(name, entries);
  }
  return defaults;
}

// ============================================================================
// OpenAPI description helper
// ============================================================================

/**
 * Build OpenAPI description for an action mount from the action map + the
 * permission map for THAT mount's subset. Used by both `/:id/action` and
 * `/action` to render an "Available actions" list with role hints.
 */
function buildActionDescription(
  actions: Record<string, ActionHandler>,
  actionPermissions: Record<string, PermissionCheck>,
): string {
  const lines = ["Unified action endpoint for state transitions.\n\n**Available actions:**"];
  for (const action of Object.keys(actions)) {
    const perm = actionPermissions[action];
    const roles = (perm as PermissionCheck | undefined)?._roles;
    const keys = (perm?._serviceScopes ?? []).map((s) => `an API key with ${s}`);
    const roleStr = roles?.length ? ` (requires: ${[...roles, ...keys].join(" or ")})` : "";
    lines.push(`- \`${action}\`${roleStr}`);
  }
  return lines.join("\n");
}

/** A ZodError's issues as `{ field, message }`, or `undefined` for any other error. */
function zodIssues(error: unknown): Array<{ field: string; message: string }> | undefined {
  if (!(error instanceof Error) || error.name !== "ZodError" || !("issues" in error))
    return undefined;
  const issues = error.issues;
  if (!Array.isArray(issues)) return undefined;
  return issues.map((issue: { path?: unknown; message?: unknown }) => ({
    field: Array.isArray(issue.path)
      ? issue.path.map(String).join(".") || "(payload)"
      : "(payload)",
    message: typeof issue.message === "string" ? issue.message : "invalid",
  }));
}
