/**
 * Action → MCP tool generation.
 *
 * Arc resources can declare `actions: { approve: fn, … }` — declarative
 * operations that REST routes dispatch through `executeAction(id, name, data)`.
 * This file translates those entries into MCP tools: one tool per action,
 * named `{resource}_{action}`, with input schema built from the action's
 * own schema (if provided) plus a mandatory `id` param.
 *
 * Permission evaluation + request-context hydration share the exact same
 * code path as CRUD tools (`evaluatePermission` + `buildRequestContext`),
 * so the REST ↔ MCP parity holds for actions as well as CRUD.
 */

import type { z } from "zod";
import type { ActionTargetCheck } from "../../core/entityHelpers.js";
import { actionSchemaIR, shouldRejectAdditionalProperties } from "../../core/schemaIR.js";
import { schemaIRToZodShape } from "../../core/schemaIRZod.js";
import type { FieldPermissionMap } from "../../permissions/fields.js";
import type { PermissionCheck } from "../../permissions/types.js";
import type { ServerAccessor } from "../../types/handlers.js";
import type {
  ArcInternalMetadata,
  IRequestContext,
  ResourcePermissions,
} from "../../types/index.js";
import { NotFoundError } from "../../utils/errors.js";
import {
  actionHandlerRequest,
  buildRequestContext,
  type McpContextExtras,
} from "./buildRequestContext.js";
import {
  auditToolAction,
  idempotencyKeyRequiredResult,
  idempotencyStoreOf,
  rateLimitedResult,
  runIdempotentTool,
  type ToolAdmission,
} from "./http-parity.js";
import {
  applyMcpReadMasking,
  evaluatePermission,
  permissionDeniedResult,
  toCallToolError,
  toCallToolSuccess,
} from "./tool-helpers.js";
import { mcpToolName } from "./toolNames.js";
import type { CallToolResult, McpExecutionWiring, ToolDefinition } from "./types.js";

/** What the action's HTTP route enforces, resolved once at tool generation. */
export interface ActionToolParity {
  readonly toolName: string;
  /** `idempotency.required`: a keyless call is 400. */
  readonly keyRequired: boolean;
  /** `dedup: 'handler'`: the key is demanded and passed through, never stored. */
  readonly handlerDedup: boolean;
  /** The target fence: not `visible` = the caller cannot read that row (404). */
  readonly fence?: (id: string, ctx: IRequestContext) => Promise<ActionTargetCheck>;
  /** The resource is audited: record the action like the route does. */
  readonly audit: boolean;
  /** The resource's rate limit, per caller. */
  readonly allow?: ToolAdmission;
}

/**
 * Convert an action's `schema` field into a Zod shape for MCP input.
 *
 * Delegates to the shared schema IR ([../../core/schemaIR.ts]). Same
 * normalization path AJV sees on the HTTP side via `buildActionBodySchema`,
 * so authors get one schema declaration for both surfaces. An
 * `additionalProperties: false` schema registers as `z.strictObject` (see
 * `resourceToTools`), so the SDK refuses unknown keys before the handler runs.
 */
export function convertActionSchemaToZod(raw: Record<string, unknown>): Record<string, z.ZodType> {
  const ir = actionSchemaIR(raw);
  return schemaIRToZodShape(ir);
}

/**
 * Build an MCP tool handler for a declarative action.
 *
 * Uses the SAME `evaluatePermission()` + `buildRequestContext()` as CRUD
 * tools — single code path for permission side effects, scope construction,
 * and request-context assembly. This eliminates the DRY/drift risk flagged
 * in the 2.10.8 review: REST and MCP action tools share identical
 * context-building machinery.
 */
export function createActionToolHandler(
  actionName: string,
  handler: (id: string, data: Record<string, unknown>, req: unknown) => Promise<unknown>,
  permissions: PermissionCheck | undefined,
  resourceName: string,
  _resourcePermissions: ResourcePermissions | undefined,
  /**
   * Raw schema the action was declared with (Zod or JSON Schema). Used ONLY
   * to detect `additionalProperties: false` — the IR is normalised again here
   * rather than threaded in, because the caller already converts it to a Zod
   * shape for `inputSchema` and the cost is negligible.
   */
  rawSchema?: Record<string, unknown>,
  /**
   * 2.15.5: when `true`, the action is mounted at the resource root
   * (`POST /<prefix>/action`) and the MCP tool's input MUST NOT include
   * an `id` field. The handler still receives `id: ""` for signature
   * parity. Defaults to `false` (legacy behavior — id-bound).
   */
  idLess = false,
  /**
   * Resource field-permission map — field-level READ masking applies to
   * action results carrying documents, matching the arc-decorator masking
   * the action's REST route applies.
   */
  fields?: FieldPermissionMap,
  /**
   * App-level execution wiring + resource meta — threads `metadata.arc`
   * (hooks/events) and the `server` accessor into the synthetic context,
   * matching what the HTTP action route's arc decorator provides.
   */
  extras?: {
    wiring?: McpExecutionWiring;
    tenantMiddlewares?: readonly unknown[];
    schemaOptions?: unknown;
    idField?: string;
    /** HTTP parity gates; see `http-parity.ts`. */
    parity?: ActionToolParity;
  },
): ToolDefinition["handler"] {
  const wiring = extras?.wiring;
  const parity = extras?.parity;
  const toolName =
    parity?.toolName ?? mcpToolName({ resource: resourceName, operation: actionName });
  const contextExtras: McpContextExtras | undefined = wiring
    ? {
        tenantMiddlewares: extras?.tenantMiddlewares,
        arc: {
          resourceName,
          schemaOptions: extras?.schemaOptions,
          permissions,
          hooks: wiring.hooks,
          events: wiring.events,
          fields,
          idField: extras?.idField,
        },
        server: {
          events: wiring.events as ServerAccessor["events"],
          audit: wiring.audit as ServerAccessor["audit"],
          log: wiring.log as ServerAccessor["log"],
        },
      }
    : { tenantMiddlewares: extras?.tenantMiddlewares };
  const ir = rawSchema ? actionSchemaIR(rawSchema) : undefined;
  const strict = ir ? shouldRejectAdditionalProperties(ir) : false;
  // The same refusal for a direct `tool.handler(...)` caller (realtime bridge,
  // tests) that never passes the SDK's strict schema. An id-less action's `id`
  // is an unknown key.
  const allowedBaseKeys = [
    ...(idLess ? [] : ["id"]),
    ...(parity?.keyRequired ? ["_idempotencyKey"] : []),
  ];
  const allowedKeys =
    strict && ir ? new Set([...allowedBaseKeys, ...Object.keys(ir.properties)]) : undefined;

  return async (rawInput, ctx) => {
    const session = ctx.session;

    const { _idempotencyKey: rawKey, ...input } = rawInput;
    const idempotencyKey = typeof rawKey === "string" && rawKey !== "" ? rawKey : undefined;
    if (parity?.keyRequired && idempotencyKey === undefined) {
      return idempotencyKeyRequiredResult(toolName);
    }

    if (allowedKeys) {
      const extras = Object.keys(input).filter((k) => !allowedKeys.has(k));
      if (extras.length > 0) {
        return toCallToolError({
          code: "arc.bad_request",
          message: `Unknown properties not allowed: ${extras.join(", ")}`,
          status: 400,
          details: [
            {
              path: "input",
              code: "unknown_properties",
              message: `Unexpected fields: ${extras.join(", ")}`,
            },
          ],
        });
      }
    }

    const permResult = await evaluatePermission(
      permissions,
      session,
      resourceName,
      actionName,
      input,
    );
    if (permResult && permResult.effect !== "allow") {
      return permissionDeniedResult({
        resource: resourceName,
        operation: `action.${actionName}`,
        reason: permResult.reason,
        session,
      });
    }

    // The "action" operation kind puts id in params, everything else in body,
    // with correct kind-discriminated scope from session + permission override.
    try {
      const inputWithAction = { ...input, action: actionName };
      const reqCtx = buildRequestContext(
        inputWithAction,
        session,
        "action",
        permResult?.policy,
        permResult?.scope,
        contextExtras,
      );

      // Id-less actions don't carry an entity handle — pass `""` to the
      // handler. Id-bound actions read `input.id` (the MCP tool advertises
      // an `id` field for those).
      const id = idLess ? "" : typeof input.id === "string" ? input.id : "";
      const { id: _discardId, ...data } = input;

      let target: unknown;
      if (!idLess && parity?.fence) {
        const check = await parity.fence(id, reqCtx);
        if (!check.visible) throw new NotFoundError(resourceName);
        target = check.doc;
      }
      if (
        parity?.allow &&
        !(await parity.allow(
          session,
          (reqCtx.metadata as ArcInternalMetadata)._scope,
          ctx.clientAddress,
        ))
      )
        return rateLimitedResult(toolName);
      const run = async (): Promise<CallToolResult> => {
        // The handler deduplicating itself reads the key where HTTP puts it.
        // The fenced row rides where the HTTP router puts it (`getActionTarget(req)`).
        const withTarget =
          target === undefined
            ? reqCtx
            : {
                ...reqCtx,
                arc: { ...(reqCtx as { arc?: Record<string, unknown> }).arc, actionTarget: target },
              };
        const req = actionHandlerRequest(
          idempotencyKey === undefined ? withTarget : { ...withTarget, idempotencyKey },
        );
        const result = await handler(id, data, req);
        if (parity?.audit) {
          await auditToolAction(wiring?.audit, {
            resourceName,
            id,
            action: actionName,
            toolName,
            session,
            log: wiring?.log,
          });
        }
        // Field-read masking mirrors the REST action route's arc decorator.
        return toCallToolSuccess(
          applyMcpReadMasking(result, { fields, session, scopeOverride: permResult?.scope }),
        );
      };
      const store = idempotencyStoreOf(wiring?.idempotencyStore);
      if (idempotencyKey !== undefined && store && !parity?.handlerDedup) {
        return await runIdempotentTool({
          store,
          allowUnfencedCompletion: wiring?.allowUnfencedCompletion,
          idempotencyTtlMs: wiring?.idempotencyTtlMs,
          idempotencyLockTimeoutMs: wiring?.idempotencyLockTimeoutMs,
          key: idempotencyKey,
          resourceName,
          operation: `action.${actionName}`,
          input,
          session,
          scope: (reqCtx.metadata as ArcInternalMetadata)._scope,
          dispatch: run,
        });
      }
      return await run();
    } catch (err) {
      // Route ArcError / HttpError throws through the canonical
      // `toErrorContract` so MCP agents see the same shape HTTP clients
      // do (`arc.not_found` 404, `arc.forbidden` 403, etc.). Raw errors
      // collapse to `arc.internal_error` 500.
      return toCallToolError(err instanceof Error ? err : new Error(String(err)));
    }
  };
}
