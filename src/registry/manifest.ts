/**
 * Resource metadata for frontend code generators — `{ name, prefix, idField,
 * versionField?, crudOps, actions[] }`, where each action carries its `mount`
 * and `requiresId`.
 *
 * A hand-rolled FE client needs a method per declarative action and drifts the
 * moment a new one is declared. Arc owns the resource definition, so it can
 * emit the list instead of the host maintaining a parallel one.
 *
 * BE-side only — arc ships no FE runtime. The host decides whether this powers
 * a fetch helper, a TanStack Query factory, an RPC client, or `.d.ts` codegen.
 *
 * @example
 * ```ts
 * // build time
 * writeFileSync('invoice.manifest.json', JSON.stringify(buildResourceManifest(r)));
 * // or at runtime, from the live registry
 * buildResourceManifestFromRegistry(arc.registry.get(name));
 * ```
 */

import { CRUD_OPERATIONS } from "../constants.js";
import type { ResourceDefinition } from "../core/defineResource.js";
import type { CrudRouteKey, RegistryEntry } from "../types/index.js";
import { type DescribedResource, describeResource } from "./describe.js";

// ============================================================================
// Manifest shape
// ============================================================================

/** Mount-point string the FE uses to derive the URL for an action call. */
export type ActionMount = "/:id/action" | "/action";

/**
 * One action entry in a resource manifest. `requiresId` is the boolean
 * the FE checks to decide whether its helper takes `(id, body)` or just
 * `(body)`; `mount` is the URL suffix to append to the resource prefix.
 */
export interface ActionManifestEntry {
  readonly name: string;
  readonly mount: ActionMount;
  readonly requiresId: boolean;
  readonly description?: string;
}

/** Aggregation entry — one per `defineAggregation()` declaration. */
export interface AggregationManifestEntry {
  readonly name: string;
  readonly path: string;
  readonly summary?: string;
  readonly description?: string;
}

/** Custom (non-CRUD, non-action) route entry. */
export interface CustomRouteManifestEntry {
  readonly method: string;
  readonly path: string;
  readonly operation?: string;
  readonly summary?: string;
}

/**
 * Single resource manifest. Everything an FE codegen needs to wire a
 * typed client over the resource's HTTP surface.
 */
export interface ResourceManifest {
  readonly name: string;
  readonly displayName: string;
  readonly prefix: string;
  readonly idField: string;
  /** Update method used for `/:id` PATCH / PUT routes. */
  readonly updateMethod: "PUT" | "PATCH" | "both";
  /** Enabled CRUD operations — filtered by `disabledRoutes` and `disableDefaultRoutes`. */
  readonly crudOps: readonly CrudRouteKey[];
  readonly actions: readonly ActionManifestEntry[];
  readonly aggregations: readonly AggregationManifestEntry[];
  readonly customRoutes: readonly CustomRouteManifestEntry[];
  /** Tenant scoping field (when set) — surfaces for FE callers that need to send `x-organization-id`. */
  readonly tenantField?: string | false;
  /**
   * Optimistic-concurrency version field — present only when the resource declares
   * `concurrency`. A client sends `If-Match: "<doc[versionField]>"` on update and gets
   * `412 arc.precondition_failed` for a stale one (arc-next: `createCrudApi(entity, { versionField })`).
   */
  readonly versionField?: string;
}

// ============================================================================
// The manifest is a view of the `describe` projection
// ============================================================================

/** A manifest from a resource's `describe` projection; both builders call only this. */
function manifestOf(d: DescribedResource): ResourceManifest {
  const crudRoutes = new Set(d.routes.filter((r) => r.kind === "crud").map((r) => r.operation));
  return {
    name: d.name,
    displayName: d.displayName,
    prefix: d.prefix,
    idField: d.idField,
    updateMethod: d.updateMethod,
    crudOps: CRUD_OPERATIONS.filter((op) => crudRoutes.has(op)),
    actions: d.actions.map((a) => ({
      name: a.name,
      mount: a.mount,
      requiresId: a.requiresId,
      ...(a.description ? { description: a.description } : {}),
    })),
    aggregations: d.aggregations.map((g) => ({
      name: g.name,
      path: `${d.prefix}/aggregations/${g.name}`,
      ...(g.summary ? { summary: g.summary } : {}),
      ...(g.description ? { description: g.description } : {}),
    })),
    customRoutes: d.routes
      .filter((r) => r.kind === "custom")
      .map((r) => ({
        method: r.method,
        path: r.path,
        ...(r.declaredOperation ? { operation: r.declaredOperation } : {}),
        ...(r.summary ? { summary: r.summary } : {}),
      })),
    ...(d.tenancy.tenantField !== undefined ? { tenantField: d.tenancy.tenantField } : {}),
    ...(d.versionField !== undefined ? { versionField: d.versionField } : {}),
  };
}

/** A manifest from a `defineResource(...)` value — the build-time codegen path. */
export function buildResourceManifest(resource: ResourceDefinition): ResourceManifest {
  return manifestOf(describeResource(resource));
}

/**
 * A manifest from a registered resource, read from the projection captured at `register()`;
 * equal to {@link buildResourceManifest} of the same definition.
 */
export function buildResourceManifestFromRegistry(entry: RegistryEntry): ResourceManifest {
  return manifestOf(entry.described);
}
