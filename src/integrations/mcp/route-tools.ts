/**
 * Custom-route → MCP tool generation.
 *
 * Converts arc's `routes[]` entries (declared via `defineResource({
 * routes: [...] })`) into MCP tools. Three handler shapes are supported:
 *
 * 1. `mcpHandler` (full bypass) — caller-supplied function owns the whole
 *    tool result; pipeline is not invoked.
 * 2. Function in `handler` (the arc pipeline) — arc's pipeline wrapper
 *    runs normally, and the envelope is serialized into the tool result.
 * 3. String handler — looks up a method on the controller by name.
 */

import { z } from "zod";
import { applyInputRules, type InputParts, type InputRules } from "../../core/inputRules.js";
import { resolvePipelineSteps } from "../../core/routerShared.js";
import type { FieldPermissionMap } from "../../permissions/fields.js";
import type { PermissionCheck } from "../../permissions/types.js";
import { executePipeline } from "../../pipeline/pipe.js";
import type { PipelineConfig, PipelineContext } from "../../pipeline/types.js";
import type { ServerAccessor } from "../../types/handlers.js";
import type { ArcInternalMetadata, IControllerResponse } from "../../types/index.js";
import {
  buildRequestContext,
  expandOperatorKeys,
  type McpContextExtras,
  type McpOperation,
} from "./buildRequestContext.js";
import {
  idempotencyKeyRequiredResult,
  idempotencyStoreOf,
  rateLimitedResult,
  runIdempotentTool,
  type ToolAdmission,
} from "./http-parity.js";
import { isZodTypeSchema, slotKeys } from "./route-input-schema.js";
import {
  applyMcpReadMasking,
  evaluatePermission,
  permissionDeniedResult,
  toCallToolError,
  toCallToolResult,
} from "./tool-helpers.js";
import type {
  CallToolResult,
  McpExecutionWiring,
  ToolContext,
  ToolDefinition,
  ToolInputSchema,
} from "./types.js";

type ControllerMethod = (ctx: unknown) => Promise<IControllerResponse>;

/**
 * Pick the IRequestContext shape MCP should produce when invoking a
 * custom route's handler. Mirrors the HTTP semantics of the route:
 *
 * | HTTP                           | MCP kind  | params  | body  | query |
 * |--------------------------------|-----------|---------|-------|-------|
 * | `GET /thing` (no :id)          | `list`    | -       | -     | input |
 * | `GET /thing/:id`               | `get`     | { id }  | -     | input |
 * | `POST /thing` (no :id)         | `create`  | -       | input | -     |
 * | `PUT|PATCH /thing/:id`         | `update`  | { id }  | rest  | -     |
 * | `DELETE /thing/:id`            | `delete`  | { id }  | -     | -     |
 * | `POST /thing/:id` (any other)  | `update`  | { id }  | rest  | -     |
 *
 * Pre-2.15.5 every custom route used `update`/`create` regardless of method.
 * That broke GET-route bridging the moment a handler read `ctx.query` — MCP
 * stuffed the input into `ctx.body` instead and the handler returned empty.
 * The `kind` mapping below is the single source of truth that keeps HTTP
 * and MCP invocations producing the same `IRequestContext` shape.
 */
export function operationKindForRoute(method: string, hasId: boolean): McpOperation {
  const upper = method.toUpperCase();
  if (upper === "GET") return hasId ? "get" : "list";
  if (upper === "DELETE") return "delete";
  // POST without :id → create; POST/PUT/PATCH with :id → update.
  if (hasId) return "update";
  return "create";
}

/**
 * Options threaded through from the orchestrator so a custom-route MCP tool
 * enforces the same contract its REST counterpart does: permissions,
 * pipeline, and resource-scoped operation name.
 *
 * HTTP-only route wiring (`routeGuards`, `preAuth`, `preHandler`, multipart)
 * deliberately doesn't apply here — those hooks operate on Fastify
 * request/reply objects that don't exist in MCP. The contract arc CAN
 * enforce (permission check + pipeline steps) now runs identically on both
 * surfaces.
 */
export interface CustomRouteToolOptions {
  readonly allow?: ToolAdmission;
  /** Resource name — used as the permission context's `resource` field. */
  readonly resourceName: string;
  /** Logical op name — keys into `pipeline` and appears in `PermissionContext.action`. */
  readonly operationName: string;
  /**
   * Permission check to evaluate before running the handler. `undefined`
   * means "no gate" — same semantics as CRUD routes without a declared
   * `permissions.<op>`. Authors who want action-router-style fail-closed
   * behaviour declare `allowPublic()` / `requireRoles(...)` explicitly.
   */
  readonly permissions?: PermissionCheck;
  /**
   * Resource-level pipeline config. Steps keyed by `operationName` run
   * around the handler — same `executePipeline` call the HTTP path uses.
   */
  readonly pipeline?: PipelineConfig;
  /**
   * Resource field-permission map — field-level READ masking applies to
   * the tool payload exactly as the HTTP arc decorator applies it to the
   * REST response for the same route.
   */
  readonly fields?: FieldPermissionMap;
  /**
   * App-level execution wiring — threads `metadata.arc` (hooks/events) +
   * `server` accessor into the synthetic context so a route handler that
   * dispatches to controller methods (or reads `ctx.server.events`) runs
   * with full HTTP parity.
   */
  readonly wiring?: McpExecutionWiring;
  readonly tenantMiddlewares?: readonly unknown[];
  /** Resource `schemaOptions` — rides on `metadata.arc` like HTTP. */
  readonly schemaOptions?: unknown;
  /** Resource `idField` — rides on `metadata.arc` for `getEntityIdField()`. */
  readonly idField?: string;
  /** Tool name, for the key-required refusal. */
  readonly toolName?: string;
  /** The route's `config.idempotency`, resolved at tool generation. */
  readonly idempotency?: RouteToolIdempotency;
  /** The route's own request schema and the rules it states beyond JSON Schema. */
  readonly input?: RouteToolInput;
}

/** How one tool call becomes the route's request. */
export interface RouteToolInput {
  readonly rules: InputRules | undefined;
  /** The flat input split into the slots the route declares; an undeclared slot is absent. */
  readonly split: (input: Record<string, unknown>) => InputParts;
}

/**
 * Split a tool's flat input the way the route declares its request: `:id` to params, a key the
 * query declares and the body does not to the query, the rest to the body.
 */
export function routeInputSplitter(route: {
  readonly method: string;
  readonly path: string;
  readonly schema?: unknown;
}): RouteToolInput["split"] {
  const schema = (route.schema ?? {}) as InputParts;
  const reads = ["GET", "HEAD"].includes(route.method.toUpperCase());
  const hasBody = !reads && Boolean(schema.body);
  const hasQuery = Boolean(schema.querystring);
  const bodyKeys = new Set(hasBody ? slotKeys(schema.body) : []);
  const queryKeys = new Set(hasQuery ? slotKeys(schema.querystring) : []);
  const pathParams = [...route.path.matchAll(/:(\w+)/g)].map((match) => match[1]);
  const hasId = pathParams.includes("id");
  return (input) => {
    const { id, ...rest } = input;
    const fields = hasId ? rest : input;
    // A path with a second parameter has no tool field for it, so its params are not judged.
    const params = hasId && pathParams.length === 1 ? { params: { id: String(id ?? "") } } : {};
    if (!hasQuery) return hasBody ? { ...params, body: { ...fields } } : params;
    // A declared key is that key; only an undeclared one may be a `field_op` filter.
    const query: Record<string, unknown> = {};
    const others: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(fields)) {
      const isQuery = queryKeys.has(key) && !bodyKeys.has(key);
      (isQuery ? query : others)[key] = value;
    }
    if (hasBody) return { ...params, querystring: query, body: others };
    return { ...params, querystring: { ...expandOperatorKeys(others), ...query } };
  };
}

/** What a route's `config.idempotency` demands of its MCP tool. */
export interface RouteToolIdempotency {
  /** `required: true`: a keyless call is refused (400), as on HTTP. */
  readonly required: boolean;
  /** `dedup: 'handler'`: the key is passed to the handler, never stored by arc. */
  readonly handlerDedup: boolean;
}

/** The route's `config.idempotency` slot, when it declares one. */
export function routeIdempotency(config: unknown): RouteToolIdempotency | undefined {
  if (typeof config !== "object" || config === null) return undefined;
  const idem: unknown = Reflect.get(config, "idempotency");
  if (typeof idem !== "object" || idem === null) return undefined;
  return {
    required: Reflect.get(idem, "required") === true,
    handlerDedup: Reflect.get(idem, "dedup") === "handler",
  };
}

/** The tool input with `_idempotencyKey` advertised (on every arm of a union of objects); any other union cannot carry a REQUIRED key (throws). */
export function withIdempotencyKeyField(
  schema: ToolInputSchema,
  required: boolean,
  routeLabel: string,
): ToolInputSchema {
  const field = required
    ? z
        .string()
        .min(1)
        .describe("Required idempotency key — reuse it on a retry; the first result replays.")
    : z
        .string()
        .optional()
        .describe(
          "Optional idempotency key — retrying with the same key and input replays the first successful result.",
        );
  if (!isZodTypeSchema(schema)) return { ...schema, _idempotencyKey: field };
  if (schema instanceof z.ZodObject) return schema.extend({ _idempotencyKey: field });
  // A union of objects carries the key on every arm; each arm keeps its own strictness.
  if (schema instanceof z.ZodUnion) {
    const objects = schema.options.filter((o) => o instanceof z.ZodObject);
    const [first, ...rest] = objects.map((o) => o.extend({ _idempotencyKey: field }));
    if (first && objects.length === schema.options.length) {
      return schema instanceof z.ZodDiscriminatedUnion
        ? z.discriminatedUnion(schema.def.discriminator, [first, ...rest])
        : z.union([first, ...rest]);
    }
  }
  if (!required) return schema;
  throw new Error(
    `[Arc/MCP] Route '${routeLabel}' declares config.idempotency but its input is a union with a ` +
      "non-object arm, which cannot carry `_idempotencyKey`. Declare `mcpHandler` for this route or " +
      "set `mcp: false`.",
  );
}

/**
 * Build an MCP tool handler for a custom route.
 *
 * Enforces the same contract as the REST route:
 *   1. **Permission evaluation** via the shared `evaluatePermission` — the
 *      exact path CRUD and action MCP tools use. Policy and scope from the
 *      `AuthorizationDecision` thread through `buildRequestContext`.
 *   2. **Pipeline integration** — function handlers run inside
 *      `executePipeline` with the same steps the HTTP path resolves.
 *   3. **Controller dispatch** for string handlers.
 *
 * `hasId` signals whether the route path uses `:id`, which determines
 * whether we treat the call as an update-shaped or create-shaped request
 * when hydrating the request context.
 */
export function createCustomRouteHandler(
  route: { handler: unknown; operation?: string; method: string; path: string },
  controller: unknown,
  hasId: boolean,
  options: CustomRouteToolOptions,
): ToolDefinition["handler"] {
  const ctrl = controller as Record<string, ControllerMethod> | undefined;
  const handlerName =
    typeof route.handler === "string"
      ? route.handler
      : (route.operation ?? slugifyRoute(route.method, route.path));
  const { resourceName, operationName, permissions, pipeline, fields, wiring } = options;
  const pipelineSteps = resolvePipelineSteps(pipeline, operationName);
  // Same shape invokeController assembles — hooks/events/server parity for
  // route handlers that dispatch to controller methods.
  const contextExtras: McpContextExtras | undefined = wiring
    ? {
        tenantMiddlewares: options.tenantMiddlewares,
        arc: {
          resourceName,
          schemaOptions: options.schemaOptions,
          permissions,
          hooks: wiring.hooks,
          events: wiring.events,
          fields,
          idField: options.idField,
        },
        server: {
          events: wiring.events as ServerAccessor["events"],
          audit: wiring.audit as ServerAccessor["audit"],
          log: wiring.log as ServerAccessor["log"],
        },
      }
    : { tenantMiddlewares: options.tenantMiddlewares };

  const idempotency = options.idempotency;
  return async (rawInput, _ctx) => {
    const session = _ctx.session;

    // `_idempotencyKey` is executor metadata, never handler input.
    const { _idempotencyKey: rawKey, ...input } = rawInput;
    const idempotencyKey = typeof rawKey === "string" && rawKey !== "" ? rawKey : undefined;
    if (idempotency?.required && idempotencyKey === undefined) {
      return idempotencyKeyRequiredResult(options.toolName ?? operationName);
    }

    // Permission evaluation — SAME path as CRUD/action tools. Without this
    // a route declared with `permissions: requireRoles(['admin'])` was
    // callable via MCP with no gate, because the MCP tool bypassed the
    // Fastify preHandler chain entirely. Fixes the high-severity parity
    // hole flagged in the 2.11 review.
    const permResult = await evaluatePermission(
      permissions,
      session,
      resourceName,
      operationName,
      input,
    );
    if (permResult && permResult.effect !== "allow") {
      return permissionDeniedResult({
        resource: resourceName,
        operation: operationName,
        reason: permResult.reason,
        session,
      });
    }

    try {
      // 2.15.5 — pick the IRequestContext shape based on HTTP method, not just
      // presence of `:id`. GET routes route input through `query` so handlers
      // that read `ctx.query` work without an explicit `mcpHandler`. See
      // `operationKindForRoute` for the full table.
      const kind = operationKindForRoute(route.method, hasId);
      const split = options.input?.split(input);
      const parts =
        split && options.input?.rules ? await applyInputRules(options.input.rules, split) : split;
      const reqCtx = buildRequestContext(
        input,
        session,
        kind,
        permResult?.policy,
        permResult?.scope,
        { ...contextExtras, parts },
      );

      if (
        options.allow &&
        !(await options.allow(
          session,
          (reqCtx.metadata as ArcInternalMetadata)._scope,
          _ctx.clientAddress,
        ))
      )
        return rateLimitedResult(operationName);

      // The key rides where the HTTP route puts it (`request.idempotencyKey`).
      const callCtx = idempotencyKey === undefined ? reqCtx : { ...reqCtx, idempotencyKey };
      const run = async (): Promise<CallToolResult> => {
        // Field-read masking at the serialization boundary — same policy
        // step `sendControllerResponse` runs for this route's REST twin.
        const emit = (envelope: IControllerResponse): CallToolResult => {
          const data = applyMcpReadMasking(envelope.data, {
            fields,
            session,
            scopeOverride: permResult?.scope,
          });
          return toCallToolResult(data === envelope.data ? envelope : { ...envelope, data });
        };

        // Function-handler case — arc's pipeline-wrapped handler is the route's
        // own `handler`. No controller lookup needed.
        if (typeof route.handler === "function") {
          const fn = route.handler as (req: typeof reqCtx) => Promise<unknown>;

          // Pipeline parity: resolve steps keyed by the route's operation name
          // (same key REST uses), wrap the handler in `executePipeline`. When
          // no steps are configured the handler runs directly — identical
          // behaviour to the REST router's fast path.
          if (pipelineSteps.length > 0) {
            const pipeCtx: PipelineContext = {
              ...callCtx,
              resource: resourceName,
              operation: operationName,
            };
            const response = await executePipeline(
              pipelineSteps,
              pipeCtx,
              async (ctx) => {
                const raw = await fn(ctx as typeof reqCtx);
                // New IControllerResponse shape: `{ data, status?, headers?, meta? }`.
                // Wrap raw return values; pass through full envelopes that already
                // carry a `data` slot.
                return raw !== null && typeof raw === "object" && "data" in raw
                  ? (raw as IControllerResponse)
                  : ({ data: raw } as IControllerResponse);
              },
              operationName,
            );
            return emit(response);
          }
          const out = (await fn(callCtx)) as unknown;
          const envelope =
            out !== null && typeof out === "object" && "data" in out
              ? (out as IControllerResponse)
              : ({ data: out } as IControllerResponse);
          return emit(envelope);
        }

        // String-handler case — look up on the controller.
        if (!ctrl) {
          return toCallToolError({
            code: "arc.internal_error",
            message: `Handler "${handlerName}" has no controller available`,
            status: 500,
          });
        }
        const method = ctrl[handlerName];
        if (typeof method !== "function") {
          return toCallToolError({
            code: "arc.internal_error",
            message: `Handler "${handlerName}" not found on controller`,
            status: 500,
          });
        }
        return emit(await method(callCtx));
      };
      const store = idempotencyStoreOf(wiring?.idempotencyStore);
      if (idempotencyKey !== undefined && store && !idempotency?.handlerDedup) {
        return await runIdempotentTool({
          store,
          allowUnfencedCompletion: wiring?.allowUnfencedCompletion,
          idempotencyTtlMs: wiring?.idempotencyTtlMs,
          idempotencyLockTimeoutMs: wiring?.idempotencyLockTimeoutMs,
          key: idempotencyKey,
          resourceName,
          operation: `route.${route.method.toUpperCase()} ${route.path}`,
          input,
          session,
          scope: (reqCtx.metadata as ArcInternalMetadata)._scope,
          dispatch: run,
        });
      }
      return await run();
    } catch (err) {
      // Canonical error contract — same shape CRUD/action/aggregation tools
      // emit. Raw `Error: ${msg}` strings lost ArcError code/status and
      // leaked internal messages to MCP clients (routes had drifted).
      return toCallToolError(err instanceof Error ? err : new Error(String(err)));
    }
  };
}

/**
 * Build an MCP tool handler around a caller-supplied `mcpHandler` — no
 * pipeline, no envelope translation, the function owns the whole
 * `CallToolResult`. Only surfaces errors as tool-error results.
 */
export function createMcpHandlerPassthrough(
  mcpHandler: (input: Record<string, unknown>, ctx: ToolContext) => Promise<CallToolResult>,
  gate: {
    readonly permissions: PermissionCheck | undefined;
    readonly resourceName: string;
    readonly operationName: string;
    /** The route's rules: checked, never applied, because the function reads the raw tool input. */
    readonly input?: RouteToolInput;
  },
): ToolDefinition["handler"] {
  return async (input, ctx) => {
    // The route's own gate, exactly as for a pipeline-backed route tool.
    const permResult = await evaluatePermission(
      gate.permissions,
      ctx.session,
      gate.resourceName,
      gate.operationName,
      input,
    );
    if (permResult && permResult.effect !== "allow") {
      return permissionDeniedResult({
        resource: gate.resourceName,
        operation: gate.operationName,
        reason: permResult.reason,
        session: ctx.session,
      });
    }
    try {
      if (gate.input?.rules) await applyInputRules(gate.input.rules, gate.input.split(input));
      return await mcpHandler(input, ctx);
    } catch (err) {
      // Same canonical contract as the pipeline-backed handlers above.
      return toCallToolError(err instanceof Error ? err : new Error(String(err)));
    }
  };
}

/**
 * Slugify `{method, path}` into a readable tool-operation name when the
 * route definition doesn't supply an explicit `operation`.
 */
export function slugifyRoute(method: string, path: string): string {
  const clean = path
    .replace(/:[^/]+/g, "")
    .replace(/^\/+|\/+$/g, "")
    .replace(/\//g, "_");
  return clean ? `${method.toLowerCase()}_${clean}` : method.toLowerCase();
}
