/**
 * The checks `arc doctor <entry>` runs over loaded resources, without booting them. Every check
 * has a stable code catalogued in `ARC_OTHER_ERRORS`; its `fix` and `docs` come from the catalog.
 */

import type { ResourceDefinition } from "../../core/defineResource.js";
import { ARC_DEPRECATIONS, type ArcDeprecation, arcDeprecation } from "../../meta/apiChanges.js";
import { catalogFix, ERROR_DOCS_PATH, errorDocAnchor } from "../../meta/errorCatalog.js";
import type { RouteDefinition } from "../../types/index.js";

export type DoctorStatus = "pass" | "warn" | "fail" | "info";

/** One line of `arc doctor --json`. */
export interface DoctorCheck {
  readonly code: string;
  readonly status: DoctorStatus;
  readonly resource?: string;
  /** `METHOD /path`, or `action <name>`. */
  readonly route?: string;
  readonly message: string;
  readonly fix: string;
  readonly docs?: string;
}

/** A check with the catalogued fix and docs anchor for its code. */
export function doctorCheck(input: {
  code: string;
  status: DoctorStatus;
  message: string;
  resource?: string;
  route?: string;
}): DoctorCheck {
  return {
    ...input,
    fix: catalogFix(input.code, ""),
    docs: `${ERROR_DOCS_PATH}#${errorDocAnchor(input.code)}`,
  };
}

/** A path or route shape that only a Fastify-native handler can serve. */
const RAW_JUSTIFIED_PATH =
  /(webhook|callback|stream|sse|events?\b|download|upload|files?\b|export|redirect|oauth|socket|\bws\b)/i;

const BODY_METHODS = new Set(["POST", "PUT", "PATCH"]);

function rawIsJustified(route: RouteDefinition): boolean {
  if (route.streamResponse === true) return true;
  if (route.config?.rawBody === true) return true;
  return RAW_JUSTIFIED_PATH.test(`${route.path} ${route.operation ?? ""}`);
}

function deprecatedRouteRows(route: RouteDefinition): ArcDeprecation[] {
  const scope = route._presetSource ? "preset-route" : "route";
  const fields = new Map<string, unknown>(Object.entries(route));
  return ARC_DEPRECATIONS.filter((row: ArcDeprecation) => {
    if (row.scope !== scope) return false;
    const value = fields.get(row.key);
    return row.form === "string" ? typeof value === "string" : value !== undefined;
  });
}

function routeChecks(r: ResourceDefinition, route: RouteDefinition): DoctorCheck[] {
  const at = { resource: r.name, route: `${route.method} ${route.path}` };
  const out: DoctorCheck[] = deprecatedRouteRows(route).map((row) =>
    doctorCheck({
      code: "doctor-deprecated-spelling",
      status: "warn",
      message: `${row.warnKey} is deprecated since ${row.since}; use ${row.replacement}`,
      ...at,
    }),
  );
  if (route._presetSource) return out;

  if (route.rawHandler !== undefined && !rawIsJustified(route)) {
    out.push(
      doctorCheck({
        code: "doctor-raw-handler-unjustified",
        status: "warn",
        message:
          "rawHandler on a route that is not a stream, file, webhook or redirect: it skips validation, field rules, hooks, audit and MCP",
        ...at,
      }),
    );
  }
  const method = route.method.toUpperCase();
  if (typeof route.handler === "function" && BODY_METHODS.has(method) && !route.schema?.body) {
    out.push(
      doctorCheck({
        code: "doctor-route-input-missing",
        status: "warn",
        message: "function handler on a write route with no body schema: any body reaches it",
        ...at,
      }),
    );
  }
  if (method !== "GET" && route.config?.idempotency === undefined) {
    out.push(
      doctorCheck({
        code: "doctor-idempotency-undeclared",
        status: "info",
        message: "mutating route with no `config.idempotency`: a retried call runs twice",
        ...at,
      }),
    );
  }
  return out;
}

function actionChecks(r: ResourceDefinition): DoctorCheck[] {
  return Object.entries(r.actions ?? {})
    .filter(([, entry]) => typeof entry === "function" || entry.idempotency === undefined)
    .map(([name]) =>
      doctorCheck({
        code: "doctor-idempotency-undeclared",
        status: "info",
        message: "action with no `idempotency`: a retried call runs twice",
        resource: r.name,
        route: `action ${name}`,
      }),
    );
}

function declaredChecks(r: ResourceDefinition): DoctorCheck[] {
  const declared = r._declared;
  if (!declared) return [];
  const out = declared.deprecatedKeys.map((id) => {
    const row = arcDeprecation(id);
    return doctorCheck({
      code: "doctor-deprecated-spelling",
      status: "warn",
      message: `\`${row.key}\` is deprecated since ${row.since}; use ${row.replacement}`,
      resource: r.name,
    });
  });
  if (declared.strictSchemas === false) {
    out.push(
      doctorCheck({
        code: "doctor-strict-schemas-off",
        status: "warn",
        message: "`strictSchemas: false`: a schema slot wrapper that validates nothing only warns",
        resource: r.name,
      }),
    );
  }
  if (declared.strictPermissions === false) {
    out.push(
      doctorCheck({
        code: "doctor-strict-permissions-off",
        status: "fail",
        message:
          "`strictPermissions: false`: a CRUD slot or preset route with no gate mounts public",
        resource: r.name,
      }),
    );
  }
  return out;
}

/** Define-time diagnostics the resource collected (already coded); `error` ones threw at define. */
function diagnosticChecks(r: ResourceDefinition): DoctorCheck[] {
  return (r._diagnostics ?? []).map((d) =>
    doctorCheck({
      code: d.code,
      status: d.severity === "info" ? "info" : d.severity === "warn" ? "warn" : "fail",
      message: d.message,
      resource: r.name,
    }),
  );
}

/** Every resource-level check, in resource order. */
export function resourceDoctorChecks(resources: readonly ResourceDefinition[]): DoctorCheck[] {
  return resources.flatMap((r) => [
    ...declaredChecks(r),
    ...diagnosticChecks(r),
    ...(r.routes ?? []).flatMap((route) => routeChecks(r, route)),
    ...actionChecks(r),
  ]);
}
