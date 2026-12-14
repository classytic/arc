/**
 * Resource Registry
 *
 * Singleton that tracks all registered resources for introspection.
 */

import type { ResourceDefinition } from "../core/defineResource.js";
import { type FieldPermissionMap, responseFieldsOf } from "../permissions/fields.js";
import type {
  IntrospectionData,
  OpenApiSchemas,
  RegistryEntry,
  RegistryStats,
  ResourcePermissions,
} from "../types/index.js";
import type { QueryParserInterface } from "../types/query.js";
import { describeResource, stringifyMeasureMap } from "./describe.js";

export interface RegisterOptions {
  module?: string;
  /** Pre-generated OpenAPI schemas */
  openApiSchemas?: OpenApiSchemas;
}

/** One enumerated wire route: the method, path and operation of a `describe` route. */
export interface RouteRow {
  method: string;
  path: string;
  operation?: string;
  handler?: string;
  summary?: string;
}

export class ResourceRegistry {
  private _resources: Map<string, RegistryEntry>;
  /**
   * Parallel map of full `DataAdapter` instances. The public `RegistryEntry.adapter`
   * field is intentionally narrowed to `{ type, name }` so introspection can be
   * JSON-serialized — but cascade / cleanup / migration helpers need the live
   * adapter (and its `.repository`) to do real work. Stored here, behind
   * `getAdapter(name)`, so the public metadata stays serializable and the
   * runtime-only handle is still reachable.
   */
  private _adapters: Map<string, unknown>;
  /** The mounted definitions, in registration order — see `getDefinitions`. */
  private _definitions: Map<string, ResourceDefinition<unknown>>;
  private _frozen: boolean;

  constructor() {
    this._resources = new Map();
    this._adapters = new Map();
    this._definitions = new Map();
    this._frozen = false;
  }

  /**
   * The live `ResourceDefinition`s that mounted, in registration order — what a host hands to
   * `mcpPlugin({ resources })` or a docs generator instead of re-collecting them. A resource
   * declaring `skipRegistry` opted out and is absent. Fresh array per call.
   * One composed module's share: `getModuleResources(fastify, name)` from `@classytic/arc/factory`.
   */
  getDefinitions(): ResourceDefinition<unknown>[] {
    return [...this._definitions.values()];
  }

  /** The live definition registered under `name`, or `undefined`. */
  getDefinition(name: string): ResourceDefinition<unknown> | undefined {
    return this._definitions.get(name);
  }

  /**
   * Get the live `DataAdapter` for a registered resource — the handle whose
   * `.repository` cascade / cleanup helpers actually call. Returns `undefined`
   * when the resource is unknown OR was registered without an adapter
   * (service-only resources). Typed loosely (`unknown`-shaped fields) so
   * consumers cast to their kit's adapter type at the use site.
   */
  getAdapter<T = unknown>(name: string): T | undefined {
    return this._adapters.get(name) as T | undefined;
  }

  /** Set only by an explicit `strictResources: false`: a duplicate name keeps the FIRST entry. */
  private _tolerateDuplicates = false;

  /** Accept a duplicate resource name (the host opted out of `strictResources`; it was warned). */
  tolerateDuplicateNames(): void {
    this._tolerateDuplicates = true;
  }

  /**
   * Register a resource. A duplicate name throws — a resource missing from the registry still
   * serves traffic but vanishes from introspection, the permission matrix and MCP.
   */
  register(resource: ResourceDefinition<unknown>, options: RegisterOptions = {}): this {
    if (this._frozen) {
      throw new Error(`Registry frozen. Cannot register '${resource.name}' after startup.`);
    }

    if (this._resources.has(resource.name)) {
      if (this._tolerateDuplicates) return this;
      throw new Error(`Resource '${resource.name}' already registered.`);
    }

    const entry: RegistryEntry = {
      name: resource.name,
      displayName: resource.displayName,
      tag: resource.tag,
      prefix: resource.prefix,
      module: options.module ?? undefined,
      adapter: resource.adapter
        ? {
            type: resource.adapter.type,
            name: resource.adapter.name,
          }
        : null,
      permissions: resource.permissions as ResourcePermissions | undefined,
      presets: resource._appliedPresets ?? [],
      described: describeResource(resource, options.module),
      customRoutes: (resource.routes ?? []).map((r) => ({
        method: r.method,
        path: r.path,
        handler:
          typeof r.handler === "string"
            ? r.handler
            : typeof r.handler === "function"
              ? r.handler.name || "anonymous"
              : "anonymous",
        operation: r.operation,
        summary: r.summary,
        description: r.description,
        permissions: r.permissions,
        // Carried so `introspectRegistry` can PUBLISH this route's gate. Dropping
        // it here is what made a route-only resource absent from the permission
        // matrix — enforced, but invisible, so every `can()` against it denied
        // everyone. See `capability` on RouteDefinition.
        capability: r.capability,
        raw: r.rawHandler !== undefined,
        schema: r.schema,
        ...((r.config?.idempotency as { required?: unknown } | undefined)?.required === true
          ? {
              idempotency: {
                required: true,
                ...((r.config?.idempotency as { dedup?: "handler"; owner?: string } | undefined)
                  ?.dedup === "handler"
                  ? {
                      dedup: "handler" as const,
                      owner: String(
                        (r.config?.idempotency as { owner?: string } | undefined)?.owner,
                      ),
                    }
                  : {}),
              },
            }
          : {}),
      })),
      events: Object.keys(resource.events ?? {}),
      registeredAt: new Date().toISOString(),
      disableDefaultRoutes: resource.disableDefaultRoutes,
      // 2.15.5 — surface tenant + cascade flag so introspection scripts and
      // `cascadeDeleteForOrganization()` can iterate without re-reading the
      // resource definition. `tenantField: undefined` is normalized to the
      // adapter-aware default at runtime; we pass it through verbatim here.
      tenantField: resource.tenantField,
      idField: resource.idField,
      versionField: resource.versionField,
      resolvedTenantPurge: resource.resolvedTenantPurge,
      updateMethod: resource.updateMethod,
      disabledRoutes: resource.disabledRoutes ? [...resource.disabledRoutes] : undefined,
      openApiSchemas: options.openApiSchemas,
      // Live map for request-time masking (realtime feed); `described.fields` is its metadata.
      fields: nonEmptyFields(responseFieldsOf(resource)),
      rateLimit: resource.rateLimit,
      idempotency: resource.idempotency,
      queryContract: readQueryContract(resource.queryParser),
      audit: resource.audit,
      // v2.8.1 — expose actions metadata + fallback permission for OpenAPI/MCP/introspection
      actionPermissions: resource.actionPermissions,
      actions: resource.actions
        ? Object.entries(resource.actions).map(([name, entry]) => {
            if (typeof entry === "function") {
              return { name };
            }
            return {
              name,
              description: entry.description,
              schema: entry.schema as Record<string, unknown> | undefined,
              permissions: entry.permissions,
              mcp: entry.mcp,
              idempotency: entry.idempotency,
              // 2.15.5: surface the mount preference so consumers (OpenAPI,
              // registry route enumeration, FE manifests) can pick the
              // right URL without re-reading the action definition.
              // `undefined` is treated as `true` (legacy id-bound default).
              id: entry.id,
            };
          })
        : undefined,
      facets: resource.facets ? true : undefined,
      // v2.13 — aggregation metadata for OpenAPI + MCP. Measures are
      // serialized to their op-tag form (`'count'` / `'sum:price'`)
      // so the doc layer doesn't have to re-implement IR walking.
      aggregations: resource.aggregations
        ? Object.entries(resource.aggregations).map(([name, entry]) => ({
            name,
            summary: entry.summary,
            description: entry.description,
            permissions: entry.permissions,
            groupBy: entry.groupBy,
            measures: stringifyMeasureMap(entry.measures),
            lookupAliases: (entry.lookups ?? []).map((l) => l.as ?? l.from),
            requireDateRange: entry.requireDateRange,
            requireFilters: entry.requireFilters,
            // 2.17 — surface the limit triad so OpenAPI docs can render
            // the `?limit` query parameter with the correct default /
            // maximum, and audit scripts know which aggs accept URL paging.
            limit: entry.limit,
            defaultLimit: entry.defaultLimit,
            maxLimit: entry.maxLimit,
            mcp: entry.mcp,
          }))
        : undefined,
      plugin: resource.toPlugin(), // Store plugin factory
    };

    this._resources.set(resource.name, entry);
    // Keep the live adapter reachable for cascade / cleanup / migration
    // helpers. The public `entry.adapter` stays serializable-narrow.
    if (resource.adapter) this._adapters.set(resource.name, resource.adapter);
    this._definitions.set(resource.name, resource);
    return this;
  }

  /**
   * Get resource by name
   */
  get(name: string): RegistryEntry | undefined {
    return this._resources.get(name);
  }

  /**
   * Get all resources
   */
  getAll(): RegistryEntry[] {
    return Array.from(this._resources.values());
  }

  /**
   * Get resources by module
   */
  getByModule(moduleName: string): RegistryEntry[] {
    return this.getAll().filter((r) => r.module === moduleName);
  }

  /**
   * Get resources by preset
   */
  getByPreset(presetName: string): RegistryEntry[] {
    return this.getAll().filter((r) => r.presets.includes(presetName));
  }

  /**
   * Check if resource exists
   */
  has(name: string): boolean {
    return this._resources.has(name);
  }

  /**
   * Get registry statistics
   *
   * `totalRoutes` is derived from `enumerateRoutes()` — single source of
   * truth shared with `getIntrospection()` and consistent with what
   * OpenAPI / Fastify actually mount. New route sources (e.g. v2.13
   * aggregations) light up here automatically.
   */
  getStats(): RegistryStats {
    const resources = this.getAll();
    const presetCounts: Record<string, number> = {};

    for (const r of resources) {
      for (const preset of r.presets) {
        presetCounts[preset] = (presetCounts[preset] ?? 0) + 1;
      }
    }

    return {
      totalResources: resources.length,
      byModule: this._groupBy(resources, "module"),
      presetUsage: presetCounts,
      totalRoutes: resources.reduce((sum, r) => sum + this.enumerateRoutes(r).length, 0),
      totalEvents: resources.reduce((sum, r) => sum + (r.events?.length ?? 0), 0),
    };
  }

  /** What `GET /_resources` serves: each resource's `describe` projection, captured at `register()`. */
  getIntrospection(): IntrospectionData {
    return {
      resources: this.getAll().map((r) => r.described),
      stats: this.getStats(),
      generatedAt: new Date().toISOString(),
    };
  }

  /**
   * Every wire route the resource mounts (CRUD as `updateMethod` and facets mount it, custom
   * routes, action mounts, aggregations): the routes of its `describe` projection.
   */
  enumerateRoutes(r: RegistryEntry): RouteRow[] {
    return r.described.routes.map(({ method, path, operation, handler, summary }) => ({
      method,
      path,
      operation,
      ...(handler !== undefined ? { handler } : {}),
      ...(summary !== undefined ? { summary } : {}),
    }));
  }

  /**
   * Freeze registry (prevent further registrations)
   */
  freeze(): void {
    this._frozen = true;
  }

  /**
   * Check if frozen
   */
  isFrozen(): boolean {
    return this._frozen;
  }

  /**
   * Unfreeze registry (allow new registrations)
   */
  unfreeze(): void {
    this._frozen = false;
  }

  /**
   * Reset registry — clear all resources, drop their parallel live-adapter
   * handles, and unfreeze.
   *
   * The `_adapters` map (added in 2.15.5 so cascade / cleanup helpers can
   * reach `adapter.repository` after registration) must clear alongside
   * `_resources`. Pre-2.16 this method dropped the public entries but
   * left the live adapters dangling, so a test that called `reset()`
   * between cases would see ghost adapters and either (a) leak a live
   * Mongo connection across describe blocks or (b) `cascadeDeleteForOrganization`
   * iterate over a defunct registry entry. Clear both halves together.
   */
  reset(): void {
    this._resources.clear();
    this._adapters.clear();
    this._definitions.clear();
    this._frozen = false;
  }

  /**
   * Group by key
   */
  private _groupBy(arr: RegistryEntry[], key: keyof RegistryEntry): Record<string, number> {
    const result: Record<string, number> = {};
    for (const item of arr) {
      const k = String(item[key] ?? "uncategorized");
      result[k] = (result[k] ?? 0) + 1;
    }
    return result;
  }
}

/** The allow-lists a query parser declares, or undefined when it declares none. */
function readQueryContract(
  parser: QueryParserInterface | undefined,
): RegistryEntry["queryContract"] {
  if (!parser) return undefined;
  const { allowedFilterFields, allowedOperators, allowedSortFields } = parser;
  const contract = {
    ...(allowedFilterFields && { filterFields: [...allowedFilterFields] }),
    ...(allowedOperators && { operators: [...allowedOperators] }),
    ...(allowedSortFields && { sortFields: [...allowedSortFields] }),
  };
  return Object.keys(contract).length > 0 ? contract : undefined;
}

/** `undefined` for a map with no entries: the realtime feed skips masking on it. */
function nonEmptyFields(map: FieldPermissionMap | undefined): FieldPermissionMap | undefined {
  return map && Object.keys(map).length > 0 ? map : undefined;
}
