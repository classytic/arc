/** Tenant preparation shared by HTTP middleware and direct transport invocation. */
import { conjoinPolicyFilters } from "../permissions/filter-merge.js";
import type { RequestScope } from "../scope/types.js";
import { getOrgId, getScopeContext, getTeamId, hasOrgAccess, isElevated } from "../scope/types.js";
import type { ArcInternalMetadata, IRequestContext, RouteDefinition } from "../types/index.js";
import { createDomainError } from "../utils/errors.js";

export type TenantFieldSpec =
  | { field: string; type: "org" }
  | { field: string; type: "team" }
  | { field: string; contextKey: string };
export type TenantPreparationMode = "strict" | "flexible" | "inject" | "crossTenant";
export interface TenantPreparation {
  readonly specs: readonly TenantFieldSpec[];
  readonly mode: TenantPreparationMode;
}
const PREPARATION = Symbol.for("arc.tenantPreparation");

export function tagTenantPreparation<T extends object>(
  middleware: T,
  preparation: TenantPreparation,
): T {
  Object.defineProperty(middleware, PREPARATION, { value: preparation });
  return middleware;
}

export function isTenantPreparation(middleware: unknown): boolean {
  return (
    typeof middleware === "function" &&
    (middleware as unknown as Record<symbol, unknown>)[PREPARATION] !== undefined
  );
}

/**
 * The resource's tenant middlewares minus body INJECTION: an action payload is a command, not
 * the document, so it is scoped (filters, `_tenantFields`) but never written into.
 */
export function withoutTenantInjection<T>(middlewares: readonly T[] | undefined): T[] {
  return (middlewares ?? []).filter((middleware) => {
    if (typeof middleware !== "function") return true;
    const preparation: unknown = Reflect.get(middleware, PREPARATION);
    return !(
      typeof preparation === "object" &&
      preparation !== null &&
      "mode" in preparation &&
      preparation.mode === "inject"
    );
  });
}

/**
 * The tenant middlewares a custom or preset route runs, per `RouteDefinition.tenantScope`.
 * The one rule HTTP and MCP share; empty when the resource has no multiTenant preset.
 */
export function routeTenantMiddlewares<T>(
  route: Pick<RouteDefinition, "tenantScope" | "_tenantSlot" | "rawHandler">,
  middlewares: Readonly<Record<string, readonly T[] | undefined>> | undefined,
): T[] {
  const scoped = middlewares?.tenantScope;
  if (!scoped?.length || route.tenantScope === false) return [];
  if (route.tenantScope === true) return [...scoped];
  if (route.rawHandler !== undefined) return [];
  if (route._tenantSlot) {
    return (middlewares?.[route._tenantSlot] ?? []).filter((mw) => isTenantPreparation(mw));
  }
  return withoutTenantInjection(scoped);
}

export function prepareTenancy(
  scope: RequestScope,
  preparation: TenantPreparation,
): {
  fields?: Record<string, string>;
  policy?: Record<string, string>;
  inject?: boolean;
  crossTenant?: boolean;
} {
  if (preparation.mode === "crossTenant") return { crossTenant: true };
  const elevated = isElevated(scope);
  if (preparation.mode === "inject" && elevated && !getOrgId(scope)) return {};
  if (preparation.mode !== "inject" && !elevated && !hasOrgAccess(scope)) {
    if (preparation.mode === "flexible") return {};
    throw createDomainError(
      scope.kind === "public" ? "arc.unauthorized" : "arc.forbidden",
      scope.kind === "public"
        ? "Authentication required for multi-tenant resources"
        : "Organization context required for this operation",
      scope.kind === "public" ? 401 : 403,
    );
  }
  const fields: Record<string, string> = {};
  const missing: string[] = [];
  for (const spec of preparation.specs) {
    const value =
      "contextKey" in spec
        ? getScopeContext(scope, spec.contextKey)
        : spec.type === "org"
          ? getOrgId(scope)
          : getTeamId(scope);
    if (value === undefined) missing.push(spec.field);
    else fields[spec.field] = value;
  }
  if (missing.length && (preparation.mode === "inject" || !elevated)) {
    throw createDomainError(
      "arc.forbidden",
      `Tenant context incomplete — missing: ${missing.join(", ")}`,
      403,
    );
  }
  return { fields, ...(preparation.mode === "inject" ? { inject: true } : { policy: fields }) };
}

export function applyTenantPreparation(
  target: Pick<ArcInternalMetadata, "_policyFilters" | "_tenantFields" | "_crossTenantRead">,
  body: unknown,
  scope: RequestScope,
  preparation: TenantPreparation,
): void {
  const result = prepareTenancy(scope, preparation);
  if (result.crossTenant) target._crossTenantRead = true;
  if (result.policy && Object.keys(result.policy).length)
    target._policyFilters = conjoinPolicyFilters(target._policyFilters, result.policy);
  if (result.fields && Object.keys(result.fields).length)
    target._tenantFields = { ...target._tenantFields, ...result.fields };
  if (result.inject && body && typeof body === "object" && result.fields)
    writeTenantFields(body, result.fields);
}

/** Per body: what each tenant field held when the caller sent it, `undefined` when it was absent. */
const sentTenantFields = new WeakMap<object, ReadonlyMap<string, unknown>>();

function writeTenantFields(body: object, fields: Readonly<Record<string, unknown>>): void {
  const sent = new Map(sentTenantFields.get(body));
  for (const field of Object.keys(fields))
    if (!sent.has(field)) sent.set(field, Reflect.get(body, field));
  sentTenantFields.set(body, sent);
  Object.assign(body, fields);
}

/** `body` as the caller sent it: the tenant fields arc wrote are taken back out. */
export function bodyAsSent(body: unknown): unknown {
  const sent = typeof body === "object" && body !== null ? sentTenantFields.get(body) : undefined;
  if (!sent) return body;
  const out: Record<string, unknown> = { ...(body as Record<string, unknown>) };
  for (const [field, value] of sent) {
    if (value === undefined) delete out[field];
    else out[field] = value;
  }
  return out;
}

/** Carry the tenant fields arc wrote into `from` over to `to`, the body that replaces it. */
export function keepTenantFields(from: unknown, to: unknown): unknown {
  const sent = typeof from === "object" && from !== null ? sentTenantFields.get(from) : undefined;
  if (!sent || typeof to !== "object" || to === null) return to;
  const written = from as Record<string, unknown>;
  writeTenantFields(to, Object.fromEntries([...sent.keys()].map((key) => [key, written[key]])));
  return to;
}

export function prepareTenantContext(
  ctx: IRequestContext,
  middlewares: readonly unknown[] | undefined,
): void {
  const meta = ctx.metadata as ArcInternalMetadata;
  for (const middleware of middlewares ?? []) {
    if (typeof middleware !== "function") continue;
    const preparation = (middleware as unknown as Record<symbol, TenantPreparation | undefined>)[
      PREPARATION
    ];
    if (preparation)
      applyTenantPreparation(meta, ctx.body, meta._scope ?? { kind: "public" }, preparation);
    if (meta._tenantFields)
      (ctx as IRequestContext & { _tenantFields?: Record<string, unknown> })._tenantFields =
        meta._tenantFields;
  }
}
