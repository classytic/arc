/**
 * Refuse a resource config key arc does not read. `tsc` misses one in plain JS, a spread
 * object, a variable, or a dependency's dist, and an unread key does nothing at all: a removed
 * `additionalRoutes` mounts no routes, a misspelt `permisions` gates nothing. The key tables
 * are `satisfies Record<keyof T, true>`, so adding a field to the type without listing it here
 * fails the build.
 */

import { type ArcApiScope, removalsFor } from "../../meta/apiChanges.js";
import type {
  ActionDefinition,
  ResourceConfig,
  ResourceMcpConfig,
  RouteDefinition,
  RouteMcpConfig,
} from "../../types/index.js";
import { ArcBootError, type BootProblem, formatBootProblems } from "../../utils/bootError.js";

const RESOURCE_KEYS = {
  name: true,
  displayName: true,
  tag: true,
  prefix: true,
  skipGlobalPrefix: true,
  adapter: true,
  controller: true,
  writes: true,
  transactional: true,
  concurrency: true,
  queryParser: true,
  permissions: true,
  schemaOptions: true,
  openApiSchemas: true,
  customSchemas: true,
  presets: true,
  hooks: true,
  pipe: true,
  fields: true,
  onFieldWriteDenied: true,
  onImmutableWrite: true,
  middlewares: true,
  routeGuards: true,
  routes: true,
  actions: true,
  actionPermissions: true,
  aggregations: true,
  disableDefaultRoutes: true,
  disabledRoutes: true,
  crud: true,
  tenantField: true,
  onTenantDelete: true,
  defaultSort: true,
  idField: true,
  lookupFields: true,
  module: true,
  events: true,
  skipValidation: true,
  skipRegistry: true,
  strictPermissions: true,
  strictSchemas: true,
  defaultLimit: true,
  maxLimit: true,
  countStrategy: true,
  referenceData: true,
  customRoutesOnly: true,
  mcp: true,
  _appliedPresets: true,
  updateMethod: true,
  rateLimit: true,
  idempotency: true,
  httpCache: true,
  facets: true,
  cache: true,
  audit: true,
  history: true,
  extensions: true,
} as const satisfies Record<keyof ResourceConfig, true>;

const ROUTE_KEYS = {
  method: true,
  path: true,
  handler: true,
  controllerMethod: true,
  permissions: true,
  capability: true,
  rawHandler: true,
  operation: true,
  summary: true,
  description: true,
  tags: true,
  preHandler: true,
  preAuth: true,
  tenantScope: true,
  _tenantSlot: true,
  streamResponse: true,
  _presetSource: true,
  fieldWrite: true,
  rateLimit: true,
  cors: true,
  schema: true,
  config: true,
  mcp: true,
  mcpHandler: true,
} as const satisfies Record<keyof RouteDefinition, true>;

const ACTION_KEYS = {
  handler: true,
  permissions: true,
  schema: true,
  parse: true,
  description: true,
  id: true,
  target: true,
  idempotency: true,
  mcp: true,
} as const satisfies Record<keyof ActionDefinition, true>;

const RESOURCE_MCP_KEYS = { name: true } as const satisfies Record<keyof ResourceMcpConfig, true>;

const TOOL_MCP_KEYS = {
  name: true,
  title: true,
  description: true,
  annotations: true,
} as const satisfies Record<keyof RouteMcpConfig, true>;

export const UNKNOWN_KEY_CODE = "config-unknown-key";
export const REMOVED_KEY_CODE = "config-removed-key";

/** Levenshtein distance, capped: only near misses matter. */
function distance(a: string, b: string): number {
  const row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let prev = row[0] as number;
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const next = row[j] as number;
      row[j] = Math.min(
        (row[j] as number) + 1,
        (row[j - 1] as number) + 1,
        prev + (a[i - 1]?.toLowerCase() === b[j - 1]?.toLowerCase() ? 0 : 1),
      );
      prev = next;
    }
  }
  return row[b.length] as number;
}

/** The closest known key within two edits, or undefined. */
export function nearestKey(key: string, known: readonly string[]): string | undefined {
  let best: string | undefined;
  let bestDistance = 3;
  for (const candidate of known) {
    const d = distance(key, candidate);
    if (d < bestDistance) {
      best = candidate;
      bestDistance = d;
    }
  }
  return best;
}

function check(
  value: unknown,
  known: Record<string, true>,
  scope: ArcApiScope,
  where: string,
  problems: BootProblem[],
): void {
  if (value === null || typeof value !== "object") return;
  const removed = removalsFor(scope);
  const knownKeys = Object.keys(known);
  for (const key of Object.keys(value)) {
    if (Object.hasOwn(known, key)) continue;
    const gone = removed.get(key);
    if (gone) {
      problems.push({
        code: REMOVED_KEY_CODE,
        message: `${where}: \`${key}\` was removed in arc ${gone.removedIn}`,
        fix: `use ${gone.replacement}`,
      });
      continue;
    }
    const near = nearestKey(key, knownKeys);
    problems.push({
      code: UNKNOWN_KEY_CODE,
      message: `${where}: unknown key \`${key}\``,
      fix: near
        ? `did you mean \`${near}\`?`
        : `remove it; the keys arc reads are listed in the ${scope} config type`,
    });
  }
}

/** Every unknown or removed key on the caller's config, its routes and its actions, in one throw. */
export function assertKnownConfigKeys(config: ResourceConfig<unknown>): void {
  const name = typeof config.name === "string" ? config.name : "(unnamed)";
  const problems: BootProblem[] = [];
  check(config, RESOURCE_KEYS, "resource", `resource '${name}'`, problems);
  check(config.mcp, RESOURCE_MCP_KEYS, "resource", `resource '${name}' mcp`, problems);
  (config.routes ?? []).forEach((route, i) => {
    const r = route as Partial<RouteDefinition>;
    const where = `resource '${name}' routes[${i}] (${r.method} ${r.path})`;
    check(route, ROUTE_KEYS, "route", where, problems);
    check(r.mcp, TOOL_MCP_KEYS, "route", `${where} mcp`, problems);
  });
  for (const [action, entry] of Object.entries(config.actions ?? {})) {
    if (typeof entry === "function") continue;
    const where = `resource '${name}' actions.${action}`;
    check(entry, ACTION_KEYS, "action", where, problems);
    check(entry.mcp, TOOL_MCP_KEYS, "action", `${where} mcp`, problems);
  }
  if (problems.length === 0) return;
  throw new ArcBootError(
    formatBootProblems(`defineResource('${name}'): config keys arc does not read`, problems),
    problems,
  );
}
