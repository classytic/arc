/**
 * `arc-describe/v2`: one resource with every operation it serves and over which transport.
 * The MCP half is read from `resourceToTools`, so an operation says `mcp: true` exactly when
 * MCP lists its tool; `arc describe` and `arc://schemas` are views of this projection.
 */

import type { ArcErrorCode } from "@classytic/repo-core/errors";
import { resolveActionPermission } from "../../core/actionPermissions.js";
import type { ResourceDefinition } from "../../core/defineResource.js";
import type { PermissionCheck } from "../../permissions/types.js";
import {
  type DescribedResource,
  describePermission,
  describeResource,
  type PermissionDescription,
} from "../../registry/describe.js";
import type { CrudRouteKey, ResourcePermissions, RouteDefinition } from "../../types/index.js";
import { toJsonSchema } from "../../utils/schemaConverter.js";
import { resolveToolCollisions, toObjectSchema } from "./createMcpServer.js";
import { resourceToTools } from "./resourceToTools.js";
import { routeIdempotency, slugifyRoute } from "./route-tools.js";
import type { McpResourceConfig, ToolDefinition } from "./types.js";

export const DESCRIBE_SCHEMA = "arc-describe/v2";

export type OperationKind = "crud" | "route" | "action" | "aggregation";

/** One thing a caller can invoke: a CRUD slot, a custom route, an action or an aggregation. */
export interface DescribedOperation {
  /** Stable id: the CRUD op (`list`), `route:<METHOD> <path>`, `action:<name>`, `aggregation:<name>`. */
  readonly id: string;
  readonly kind: OperationKind;
  readonly name: string;
  /** Present when HTTP serves it. */
  readonly http?: { readonly method: string; readonly path: string };
  /** JSON Schema of the input: the MCP tool's when MCP serves it, else the declared HTTP slot. */
  readonly input?: Record<string, unknown>;
  readonly permission?: PermissionDescription;
  readonly idempotency?: { readonly required: boolean; readonly dedup?: "handler" };
  /** The `arc.*` wire codes the operation can answer with. */
  readonly errors: readonly ArcErrorCode[];
  readonly transports: { readonly http: boolean; readonly mcp: boolean };
  /** The MCP tool name, when `transports.mcp`. */
  readonly tool?: string;
}

export interface DescribedResourceV2 extends DescribedResource {
  readonly operations: DescribedOperation[];
  /** Why an MCP server would refuse to build this resource's tools; no operation is `mcp` then. */
  readonly mcpRefused?: string;
}

/**
 * A fenced store that never runs: lets `resourceToTools` build tools that demand a key without
 * an app. The `_idempotencyKey` input it adds is stripped; `idempotency` states the contract.
 */
const DESCRIBE_ONLY_STORE = {
  get: async () => undefined,
  set: async () => undefined,
  tryLock: async () => false,
  unlock: async () => undefined,
  setIfLocked: async () => false,
};

const IDEMPOTENCY_INPUT = "_idempotencyKey";

const CRUD_MOUNTS: ReadonlyArray<{ op: CrudRouteKey; method: string; suffix: string }> = [
  { op: "list", method: "GET", suffix: "" },
  { op: "get", method: "GET", suffix: "/:id" },
  { op: "create", method: "POST", suffix: "" },
  { op: "update", method: "PATCH", suffix: "/:id" },
  { op: "delete", method: "DELETE", suffix: "/:id" },
];

function toolInput(tool: ToolDefinition): Record<string, unknown> | undefined {
  const json = toJsonSchema(toObjectSchema(tool.inputSchema), "draft-2020-12", "warn", "input");
  if (!json) return undefined;
  const props = json.properties;
  if (!props || typeof props !== "object" || !(IDEMPOTENCY_INPUT in props)) return json;
  const { [IDEMPOTENCY_INPUT]: _key, ...rest } = props as Record<string, unknown>;
  const required = Array.isArray(json.required)
    ? json.required.filter((k) => k !== IDEMPOTENCY_INPUT)
    : undefined;
  return { ...json, properties: rest, ...(required ? { required } : {}) };
}

function declaredInput(schema: unknown): Record<string, unknown> | undefined {
  return schema ? toJsonSchema(schema, "draft-2020-12", "warn", "input") : undefined;
}

/** Wire codes from the operation's shape: gate, input, target id, key, kind. */
function errorsOf(op: {
  kind: OperationKind;
  permission?: PermissionDescription;
  input?: unknown;
  byId: boolean;
  idempotency?: { required: boolean };
  rateLimited: boolean;
  extra?: readonly ArcErrorCode[];
}): ArcErrorCode[] {
  const out = new Set<ArcErrorCode>();
  if (op.permission?.type !== "public") {
    out.add("arc.unauthorized");
    out.add("arc.forbidden");
  }
  if (op.input !== undefined) out.add("arc.validation_error");
  if (op.byId) out.add("arc.not_found");
  if (op.kind === "action") out.add("arc.invalid_action");
  if (op.idempotency) {
    if (op.idempotency.required) out.add("arc.idempotency_key_required");
    out.add("arc.idempotency_key_reused");
    out.add("arc.idempotency_conflict");
  }
  if (op.rateLimited) out.add("arc.rate_limited");
  for (const code of op.extra ?? []) out.add(code);
  return [...out];
}

/**
 * The resource's MCP tools by `source`, as an MCP server built from it would list them, or the
 * refusal an MCP server would boot with (then no operation is served over MCP).
 */
function toolsBySource(
  resource: ResourceDefinition,
  mcp: McpResourceConfig | false | undefined,
): { tools: Map<string, ToolDefinition>; refused?: string } {
  if (mcp === false || resource.mcp === false) return { tools: new Map() };
  let built: ToolDefinition[];
  try {
    built = resolveToolCollisions(
      resourceToTools(resource, {
        ...(mcp ?? {}),
        wiring: { idempotencyStore: DESCRIBE_ONLY_STORE },
      }),
    );
  } catch (err) {
    return { tools: new Map(), refused: err instanceof Error ? err.message : String(err) };
  }
  return { tools: new Map(built.flatMap((t) => (t.source ? [[t.source, t] as const] : []))) };
}

function routeSource(resource: ResourceDefinition, route: RouteDefinition, opName: string): string {
  return route._presetSource
    ? `preset:${route._presetSource}:${resource.name}:${opName}`
    : `route:${resource.name}:${route.method} ${route.path}`;
}

/** Every operation of `resource`, joined to the MCP tool that serves it (by `source`). */
function describeOperations(
  resource: ResourceDefinition,
  tools: ReadonlyMap<string, ToolDefinition>,
): DescribedOperation[] {
  const rateLimited = Boolean(resource.rateLimit);
  const ops: DescribedOperation[] = [];
  const disabled = new Set<string>(resource.disabledRoutes ?? []);
  const keyed = new Set<string>(resource.idempotency?.required ?? []);
  const perms = resource.permissions as ResourcePermissions | undefined;

  for (const { op, method, suffix } of CRUD_MOUNTS) {
    const http = !resource.disableDefaultRoutes && !disabled.has(op);
    const tool = tools.get(`crud:${resource.name}:${op}`);
    if (!http && !tool) continue;
    const gate = perms?.[op];
    const permission = gate ? describePermission(gate) : undefined;
    const idempotency = keyed.has(op) ? { required: true } : undefined;
    const input = tool
      ? toolInput(tool)
      : declaredInput(
          op === "create" || op === "update" ? resource.customSchemas?.[op]?.body : undefined,
        );
    ops.push({
      id: op,
      kind: "crud",
      name: op,
      ...(http ? { http: { method, path: `${resource.prefix}${suffix}` } } : {}),
      ...(input ? { input } : {}),
      ...(permission ? { permission } : {}),
      ...(idempotency ? { idempotency } : {}),
      errors: errorsOf({
        kind: "crud",
        permission,
        input,
        byId: suffix !== "",
        idempotency,
        rateLimited,
      }),
      transports: { http, mcp: tool !== undefined },
      ...(tool ? { tool: tool.name } : {}),
    });
  }

  for (const route of resource.routes ?? []) {
    const opName = route.operation ?? slugifyRoute(route.method, route.path);
    const tool = tools.get(routeSource(resource, route, opName));
    const permission = describePermission(route.permissions);
    const declared = routeIdempotency(route.config);
    const idempotency = declared
      ? {
          required: declared.required,
          ...(declared.handlerDedup ? { dedup: "handler" as const } : {}),
        }
      : undefined;
    const input = tool ? toolInput(tool) : declaredInput(route.schema?.body);
    ops.push({
      id: `route:${route.method} ${route.path}`,
      kind: "route",
      name: opName,
      http: { method: route.method, path: `${resource.prefix}${route.path}` },
      ...(input ? { input } : {}),
      permission,
      ...(idempotency ? { idempotency } : {}),
      errors: errorsOf({
        kind: "route",
        permission,
        input,
        byId: route.path.includes(":id"),
        idempotency,
        rateLimited: route.rateLimit !== undefined ? Boolean(route.rateLimit) : rateLimited,
      }),
      transports: { http: true, mcp: tool !== undefined },
      ...(tool ? { tool: tool.name } : {}),
    });
  }

  for (const [name, entry] of Object.entries(resource.actions ?? {})) {
    const def = typeof entry === "function" ? undefined : entry;
    const tool = tools.get(`action:${resource.name}:${name}`);
    const gate = resolveActionPermission({
      action: entry,
      resourcePermissions: perms,
      resourceActionPermissions: resource.actionPermissions as PermissionCheck | undefined,
    });
    const permission = describePermission(gate);
    const idempotency = def?.idempotency
      ? {
          required: def.idempotency.required,
          ...(def.idempotency.dedup ? { dedup: def.idempotency.dedup } : {}),
        }
      : undefined;
    const byId = def?.id !== false;
    const input = tool ? toolInput(tool) : declaredInput(def?.schema);
    ops.push({
      id: `action:${name}`,
      kind: "action",
      name,
      http: { method: "POST", path: `${resource.prefix}${byId ? "/:id/action" : "/action"}` },
      ...(input ? { input } : {}),
      permission,
      ...(idempotency ? { idempotency } : {}),
      errors: errorsOf({ kind: "action", permission, input, byId, idempotency, rateLimited }),
      transports: { http: true, mcp: tool !== undefined },
      ...(tool ? { tool: tool.name } : {}),
    });
  }

  for (const [name, agg] of Object.entries(resource.aggregations ?? {})) {
    const tool = tools.get(`aggregation:${resource.name}:${name}`);
    const permission = describePermission(agg.permissions);
    const input = tool ? toolInput(tool) : undefined;
    const extra: ArcErrorCode[] = ["arc.aggregation.max_groups_exceeded"];
    if (agg.requireFilters?.length) extra.push("arc.aggregation.required_filter_missing");
    if (agg.requireDateRange) {
      extra.push(
        "arc.aggregation.required_date_range_missing",
        "arc.aggregation.date_range_exceeded",
      );
    }
    ops.push({
      id: `aggregation:${name}`,
      kind: "aggregation",
      name,
      http: { method: "GET", path: `${resource.prefix}/aggregations/${name}` },
      ...(input ? { input } : {}),
      permission,
      errors: errorsOf({ kind: "aggregation", permission, input, byId: false, rateLimited, extra }),
      transports: { http: true, mcp: tool !== undefined },
      ...(tool ? { tool: tool.name } : {}),
    });
  }

  return ops;
}

/**
 * {@link describeResource} plus every operation: the `arc-describe/v2` resource. `mcp` is the
 * MCP server's per-resource tool config, `false` when the server does not expose the resource.
 */
export function describeResourceV2(
  resource: ResourceDefinition,
  options: { module?: string; mcp?: McpResourceConfig | false } = {},
): DescribedResourceV2 {
  const { tools, refused } = toolsBySource(resource, options.mcp);
  return {
    ...describeResource(resource, options.module),
    operations: describeOperations(resource, tools),
    ...(refused ? { mcpRefused: refused } : {}),
  };
}
