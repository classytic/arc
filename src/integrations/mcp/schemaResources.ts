/**
 * MCP discovery resources, as views of the `arc-describe/v2` projection:
 *
 * - arc://schemas          → each resource's name, prefix, presets and the ids of its MCP operations
 * - arc://schemas/{name}   → the resource's visible field rules and MCP operations (input, gate,
 *   idempotency, error codes, tool), with `callable` per operation for the caller in `authRef`
 */

import { resolveActionPermission } from "../../core/actionPermissions.js";
import type { ResourceDefinition } from "../../core/defineResource.js";
import { explainAccess, type PermissionRequirement } from "../../permissions/explain.js";
import type { PermissionCheck } from "../../permissions/types.js";
import { getScopeContextMap, getServiceScopes, hasOrgAccess, isMember } from "../../scope/types.js";
import type { ResourcePermissions } from "../../types/index.js";
import { buildScope } from "./buildRequestContext.js";
import type { AuthRef, McpServerInstance } from "./createMcpServer.js";
import {
  DESCRIBE_SCHEMA,
  type DescribedOperation,
  type DescribedResourceV2,
  describeResourceV2,
} from "./describeV2.js";
import { slugifyRoute } from "./route-tools.js";
import type { McpAuthResult, McpResourceConfig, ToolDefinition } from "./types.js";

/**
 * Whether the caller may call an operation, decided from the gate's static metadata:
 * `true`, a definite refusal naming the code the call would return, or `conditional`
 * when the gate reads request-time state.
 */
export type McpCallable =
  | true
  | {
      decision: "deny";
      code: "arc.unauthorized" | "arc.forbidden";
      reason: string;
      requires: PermissionRequirement;
    }
  | { decision: "conditional"; reason: string; requires: PermissionRequirement };

/** The per-resource config the server built its tools with (`overrides[name]`, prefix resolved). */
type SchemaOverrides = Record<string, McpResourceConfig | undefined>;

const described = new WeakMap<
  ResourceDefinition,
  { config: McpResourceConfig | undefined; value: DescribedResourceV2 }
>();

/** The v2 projection for the config the tools were built with; built once per (resource, config). */
function describedFor(r: ResourceDefinition, config: McpResourceConfig | undefined) {
  const hit = described.get(r);
  if (hit && hit.config === config) return hit.value;
  const value = describeResourceV2(r, config ? { mcp: config } : {});
  described.set(r, { config, value });
  return value;
}

function mcpOperations(d: DescribedResourceV2): DescribedOperation[] {
  return d.operations.filter((op) => op.transports.mcp);
}

// ============================================================================
// Main
// ============================================================================

/**
 * Register MCP Resources for schema discovery.
 */
export function registerSchemaResources(
  server: McpServerInstance | unknown,
  resources: ResourceDefinition[],
  overrides?: SchemaOverrides,
  authRef?: AuthRef,
): void {
  const srv = server as McpServerInstance;

  // ── arc://schemas — all resources overview ──
  srv.registerResource(
    "schemas",
    "arc://schemas",
    {
      title: "Arc Resource Schemas",
      description: "All available resources",
      mimeType: "application/json",
    },
    async () => ({
      contents: [
        {
          uri: "arc://schemas",
          mimeType: "application/json",
          text: JSON.stringify(
            {
              $schema: DESCRIBE_SCHEMA,
              resources: resources.map((r) => {
                const d = describedFor(r, overrides?.[r.name]);
                return {
                  name: d.name,
                  displayName: d.displayName,
                  prefix: d.prefix,
                  presets: d.presets,
                  operations: mcpOperations(d).map((op) => op.id),
                };
              }),
            },
            null,
            2,
          ),
        },
      ],
    }),
  );

  // ── arc://schemas/{name} — per-resource detail ──
  for (const r of resources) {
    const uri = `arc://schemas/${r.name}`;

    srv.registerResource(
      `schema-${r.name}`,
      uri,
      {
        title: `${r.displayName} Schema`,
        description: `Schema for ${r.displayName}`,
        mimeType: "application/json",
      },
      async () => {
        const d = describedFor(r, overrides?.[r.name]);
        const operations = mcpOperations(d);
        const session = authRef?.current ?? null;
        const callable = Object.fromEntries(
          operations.map((op) => [op.id, callableFor(gateOf(r, op), session)]),
        );
        return {
          contents: [
            {
              uri,
              mimeType: "application/json",
              text: JSON.stringify(
                {
                  $schema: DESCRIBE_SCHEMA,
                  name: d.name,
                  displayName: d.displayName,
                  prefix: d.prefix,
                  idField: d.idField,
                  presets: d.presets,
                  fieldRules: d.fieldRules,
                  filterableFields: d.filterableFields,
                  operations,
                  callable,
                },
                null,
                2,
              ),
            },
          ],
        };
      },
    );
  }
}

/**
 * The tools `tools/list` shows this caller: every tool except one whose gate definitely refuses
 * them (the same `callable` verdict `arc://schemas/{name}` reports). A gate that reads the record
 * or the body is `conditional` and stays listed; the call still runs the gate itself.
 */
export function toolsListedFor(
  tools: readonly ToolDefinition[],
  resources: readonly ResourceDefinition[],
  session: McpAuthResult | null,
): ToolDefinition[] {
  const byName = new Map(resources.map((r) => [r.name, r]));
  return tools.filter((tool) => {
    const gate = gateOfTool(tool, byName);
    if (!gate.found) return true;
    const verdict = callableFor(gate.check, session);
    return verdict === true || verdict.decision !== "deny";
  });
}

/** A tool's gate from its `source`; `found: false` for a tool no resource operation owns. */
function gateOfTool(
  tool: ToolDefinition,
  byName: ReadonlyMap<string, ResourceDefinition>,
): { found: true; check: PermissionCheck | undefined } | { found: false } {
  const source = tool.source ?? "";
  const [kind = "", ...rest] = source.split(":");
  const preset = kind === "preset" ? rest.shift() : undefined;
  const r = byName.get(rest.shift() ?? "");
  const name = rest.join(":");
  if (!r) return { found: false };
  switch (kind) {
    case "crud":
    case "action":
    case "aggregation":
      return { found: true, check: gateOf(r, { kind, name, id: "" }) };
    case "route":
      return { found: true, check: gateOf(r, { kind, name: "", id: `route:${name}` }) };
    case "preset": {
      const route = r.routes.find(
        (rt) =>
          rt._presetSource === preset &&
          (rt.operation ?? slugifyRoute(rt.method, rt.path)) === name,
      );
      return route ? { found: true, check: route.permissions } : { found: false };
    }
    default:
      return { found: false };
  }
}

/** The PermissionCheck behind an operation, resolved as the tool resolves it. */
function gateOf(
  r: ResourceDefinition,
  op: Pick<DescribedOperation, "kind" | "name" | "id">,
): PermissionCheck | undefined {
  switch (op.kind) {
    case "crud":
      return (r.permissions as ResourcePermissions | undefined)?.[
        op.name as keyof ResourcePermissions
      ];
    case "route":
      return r.routes.find((route) => `route:${route.method} ${route.path}` === op.id)?.permissions;
    case "action": {
      const entry = r.actions?.[op.name];
      return entry
        ? resolveActionPermission({
            action: entry,
            resourcePermissions: r.permissions as ResourcePermissions | undefined,
            resourceActionPermissions: r.actionPermissions as PermissionCheck | undefined,
          })
        : undefined;
    }
    case "aggregation":
      return r.aggregations?.[op.name]?.permissions;
  }
}

/**
 * The caller's verdict for one gate, with the code the tool would refuse with: no session
 * refuses as `arc.unauthorized` unless the gate is public or reads request-time state.
 */
function callableFor(
  check: PermissionCheck | undefined,
  session: McpAuthResult | null,
): McpCallable {
  if (!check) return true;
  const scope = buildScope(session);
  const { decision, reason, requirement } = explainAccess(check, {
    roles: session?.roles ?? [],
    orgRoles: isMember(scope) ? scope.orgRoles : [],
    scope: getScopeContextMap(scope) ?? {},
    // The predicate `requireOrgMembership()` enforces: an API key bound to an organization passes it.
    member: hasOrgAccess(scope),
    serviceScopes: getServiceScopes(scope),
  });
  if (decision === "allow") return true;
  const anonymousRefused =
    session === null &&
    (decision === "deny" || requirement.kind !== "authenticated" || check._requiresAuth === true);
  if (anonymousRefused) {
    return {
      decision: "deny",
      code: "arc.unauthorized",
      reason: "requires authentication",
      requires: requirement,
    };
  }
  if (decision === "deny") {
    return { decision, code: "arc.forbidden", reason, requires: requirement };
  }
  return { decision, reason, requires: requirement };
}
