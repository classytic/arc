/**
 * Audit Plugin
 *
 * Optional audit trail. Disabled by default — enable explicitly.
 *
 * @example
 * ```ts
 * import { auditPlugin } from '@classytic/arc/audit';
 *
 * // Development: in-memory default (no options needed)
 * await fastify.register(auditPlugin, { enabled: true });
 *
 * // Production: pass any RepositoryLike — mongokit / prismakit / custom
 * import { Repository } from '@classytic/mongokit';
 * await fastify.register(auditPlugin, {
 *   enabled: true,
 *   repository: new Repository(AuditEntryModel),
 * });
 * ```
 */

import type { RepositoryLike } from "@classytic/repo-core/adapter";
import type { FastifyInstance, FastifyPluginAsync, FastifyRequest } from "fastify";
import fp from "fastify-plugin";
import { transactionContext } from "../context/transactionContext.js";
import { clientAddress } from "../scope/clientAddress.js";
import { getClientId, getUserId, type RequestScope } from "../scope/types.js";
import type { UserBase } from "../types/index.js";
import { declareRuntimeCapability } from "../utils/runtimeCapabilities.js";
import { repositoryAsAuditStore } from "./repository-audit-adapter.js";
import type { AuditContext, AuditEntry, AuditStore } from "./stores/interface.js";
import { createAuditEntry } from "./stores/interface.js";
import { MemoryAuditStore } from "./stores/memory.js";

export interface AuditPluginOptions {
  /** Enable audit logging (default: false) */
  enabled?: boolean;
  /**
   * Repository managing the audit collection. Arc consumes it **directly**
   * — no wrapping, no aliases, no proxy classes. Pass any object that
   * implements arc's `RepositoryLike` (mongokit's `Repository`, prismakit's
   * repo, a custom implementation). Arc calls `repository.create(entry)` to
   * log and `repository.findAll(filter, options)` to query.
   *
   * If neither `repository` nor `customStores` is provided, falls back to
   * `MemoryAuditStore` (intended for dev / tests only).
   */
  repository?: RepositoryLike;
  /**
   * Custom audit stores — for backends that aren't repositories (Kafka, S3,
   * OpenTelemetry exporter, etc.). Each must implement the `AuditStore`
   * interface. `repository` and `customStores` compose: entries get logged
   * to every store.
   */
  customStores?: AuditStore[];
  /**
   * Retention policy — optional. Entries older than `maxAgeMs` are purged
   * on a timer (`purgeIntervalMs`, default 24h). Stores that implement
   * `purgeOlderThan` participate; append-only stores are skipped.
   *
   * Apps on MongoDB can instead declare a TTL index on the audit
   * collection's `timestamp` field — server-side TTL is cheaper than a
   * periodic delete. Both approaches coexist: `fastify.audit.purge(...)`
   * is always available for manual / cron-driven purges.
   *
   * Set `purgeIntervalMs: 0` to skip the timer (manual purge only).
   */
  retention?: {
    /** Max entry age in ms. Entries with `timestamp < now - maxAgeMs` are purged. */
    maxAgeMs: number;
    /** Interval between purges in ms. Default 86_400_000 (24h). 0 disables the timer. */
    purgeIntervalMs?: number;
  };
  /**
   * Unit-of-Work session provider for the built-in `repository` store. When a
   * request runs inside a `transactionContext.run(session, …)` scope, the audit
   * row is written **with that session**, so it commits/rolls back atomically
   * with the domain write. Defaults to `() => transactionContext.get()`, so
   * atomic audit works out of the box for kits that honor a write session
   * (mongokit). Outside a transaction scope the provider returns `undefined`
   * and the audit write proceeds session-less (unchanged). Pass `false` (or
   * `() => undefined`) to opt out.
   */
  sessionProvider?: (() => unknown) | false;
  /**
   * Automatically audit CRUD operations via the hook system (default: true when enabled).
   * When enabled, create/update/delete operations are auto-logged without manual calls.
   *
   * **Three opt-in patterns** — pick the one that matches your app:
   *
   * 1. **Per-resource opt-in (recommended for most apps)** — set `audit: true` on each
   *    resource. Audit only fires for those resources. No global `include`/`exclude` needed.
   *    ```ts
   *    defineResource({ name: 'order', audit: true });
   *    // auditPlugin auto-detects which resources opted in
   *    ```
   *
   * 2. **Allowlist mode** — set `include: ['order', 'invoice']` for centralized config.
   *    Only listed resources are audited.
   *
   * 3. **Denylist mode** — set `exclude: ['health', 'metrics']` to audit everything except
   *    listed resources. Use sparingly — leads to growing exclude lists.
   *
   * Default behavior (`autoAudit: true`): denylist mode with no exclusions (audit everything).
   * For most apps, switching to per-resource opt-in is cleaner.
   *
   * - `true`: Audit all CRUD operations on all resources (legacy default)
   * - `{ operations: ['create', 'delete'] }`: Only specific operations
   * - `{ include: ['order'] }`: Allowlist — only listed resources
   * - `{ exclude: ['health'] }`: Denylist — all except listed
   * - `{ perResource: true }`: Only resources with `audit: true` in their definition
   * - `false`: Disable auto-audit (manual `fastify.audit.*()` calls only)
   */
  autoAudit?:
    | boolean
    | {
        operations?: ("create" | "update" | "delete")[];
        /** Allowlist — only listed resources are audited (mutually exclusive with exclude) */
        include?: string[];
        /** Denylist — audit everything except listed resources */
        exclude?: string[];
        /**
         * Per-resource opt-in mode: only audit resources with `audit: true` in their
         * `defineResource()` config. The cleanest pattern for most apps.
         */
        perResource?: boolean;
      };
}

declare module "fastify" {
  interface FastifyInstance {
    /** Log an audit entry */
    audit: AuditLogger;
  }

  interface FastifyRequest {
    /**
     * Audit context for the current request. The actor and organization are read from
     * the VALIDATED scope when this is read — never captured before auth ran.
     */
    auditContext?: AuditContext;
    /** Extra fields a handler attaches to the audit row arc writes for this request. */
    auditMetadata?: Record<string, unknown>;
  }
}

export interface AuditLogger {
  /** Log a create action */
  create: (
    resource: string,
    documentId: string,
    data: Record<string, unknown>,
    context?: AuditContext,
  ) => Promise<void>;

  /** Log an update action */
  update: (
    resource: string,
    documentId: string,
    before: Record<string, unknown>,
    after: Record<string, unknown>,
    context?: AuditContext,
  ) => Promise<void>;

  /** Log a delete action */
  delete: (
    resource: string,
    documentId: string,
    data: Record<string, unknown>,
    context?: AuditContext,
  ) => Promise<void>;

  /** Log a restore action (soft delete undo) */
  restore: (
    resource: string,
    documentId: string,
    data: Record<string, unknown>,
    context?: AuditContext,
  ) => Promise<void>;

  /** Log a custom action */
  custom: (
    resource: string,
    documentId: string,
    action: string,
    data?: Record<string, unknown>,
    context?: AuditContext,
  ) => Promise<void>;

  /**
   * A logger bound to one request: every entry's actor and organization come from that
   * request's validated scope, so a caller can neither forget nor forge them.
   */
  forRequest: (request: AuditRequestLike) => RequestAuditLogger;

  /** Query audit logs (if stores support it) */
  query: (options: import("./stores/interface.js").AuditQueryOptions) => Promise<AuditEntry[]>;

  /**
   * Purge audit entries older than `cutoff` across every registered store.
   * Returns the total number of entries deleted. Stores that don't support
   * deletion (append-only emitters) are skipped silently.
   */
  purge: (cutoff: Date) => Promise<number>;
}

const auditPlugin: FastifyPluginAsync<AuditPluginOptions> = async (
  fastify: FastifyInstance,
  opts: AuditPluginOptions = {},
) => {
  const {
    enabled = false,
    repository,
    customStores = [],
    sessionProvider = () => transactionContext.get(),
  } = opts;

  // Skip if not enabled
  if (!enabled) {
    // Provide no-op audit methods
    fastify.decorate("audit", createNoopLogger());
    fastify.decorateRequest("auditContext", undefined);
    fastify.decorateRequest("auditMetadata", undefined);
    fastify.log?.debug?.("Audit plugin disabled");
    return;
  }

  // Assemble stores. When `repository` is passed, we consume it directly —
  // no adapter class, no indirection. `repositoryAsStore` below is an inline
  // closure that maps AuditStore vocabulary to RepositoryLike calls. Custom
  // stores (Kafka, S3, etc.) compose alongside; memory is the final fallback
  // for dev / tests.
  const stores: AuditStore[] = [];
  if (repository) {
    stores.push(
      repositoryAsAuditStore(repository, {
        sessionProvider: sessionProvider === false ? undefined : sessionProvider,
      }),
    );
  }
  stores.push(...customStores);
  const memoryFallback = stores.length === 0;
  if (memoryFallback) stores.push(new MemoryAuditStore());

  // Runtime capability: the fallback ring buffer lives in this process — the
  // trail a second replica writes is invisible here, and both vanish on
  // restart. Anything the host wired (repository or custom stores) is
  // presumed durable.
  declareRuntimeCapability(fastify, {
    subsystem: "audit.store",
    durability: memoryFallback ? "memory" : "shared",
    detail: "default MemoryAuditStore: the trail is replica-local and lost on restart",
  });

  // Log to all stores
  async function logToStores(entry: AuditEntry): Promise<void> {
    await Promise.all(stores.map((store) => store.log(entry)));
  }

  // Create audit logger
  const audit: AuditLogger = {
    async create(resource, documentId, data, context) {
      const entry = createAuditEntry(resource, documentId, "create", context ?? {}, {
        after: data,
      });
      await logToStores(entry);
    },

    async update(resource, documentId, before, after, context) {
      const entry = createAuditEntry(resource, documentId, "update", context ?? {}, {
        before,
        after,
      });
      await logToStores(entry);
    },

    async delete(resource, documentId, data, context) {
      const entry = createAuditEntry(resource, documentId, "delete", context ?? {}, {
        before: data,
      });
      await logToStores(entry);
    },

    async restore(resource, documentId, data, context) {
      const entry = createAuditEntry(resource, documentId, "restore", context ?? {}, {
        after: data,
      });
      await logToStores(entry);
    },

    async custom(resource, documentId, action, data, context) {
      const entry = createAuditEntry(resource, documentId, "custom", context ?? {}, {
        metadata: { customAction: action, ...data },
      });
      await logToStores(entry);
    },

    forRequest(request) {
      const ctx = (): AuditContext => auditContextOf(request);
      return {
        create: (resource, documentId, data) => audit.create(resource, documentId, data, ctx()),
        update: (resource, documentId, before, after) =>
          audit.update(resource, documentId, before, after, ctx()),
        delete: (resource, documentId, data) => audit.delete(resource, documentId, data, ctx()),
        restore: (resource, documentId, data) => audit.restore(resource, documentId, data, ctx()),
        custom: (resource, documentId, action, data) =>
          audit.custom(resource, documentId, action, data, ctx()),
      };
    },

    async query(options) {
      // Use first store that supports querying
      for (const store of stores) {
        if (store.query) {
          return store.query(options);
        }
      }
      return [];
    },

    async purge(cutoff) {
      // Fan out across every store that supports deletion. Append-only
      // stores (Kafka/S3 emitters without purgeOlderThan) are skipped.
      let total = 0;
      for (const store of stores) {
        if (store.purgeOlderThan) {
          total += await store.purgeOlderThan(cutoff);
        }
      }
      return total;
    },
  };

  fastify.decorate("audit", audit);

  // A getter, not a value captured in `onRequest`: global onRequest hooks run BEFORE a
  // route authenticates, so a captured context carried no actor on every authed route.
  fastify.decorateRequest("auditContext", {
    getter(this: FastifyRequest) {
      return auditContextOf(this);
    },
  });
  fastify.decorateRequest("auditMetadata", undefined);

  // Retention — periodic auto-purge. `purgeIntervalMs: 0` disables the
  // timer; manual `fastify.audit.purge(...)` still works.
  const retention = opts.retention;
  let retentionTimer: NodeJS.Timeout | null = null;
  if (retention) {
    const interval = retention.purgeIntervalMs ?? 86_400_000;
    if (interval > 0) {
      retentionTimer = setInterval(() => {
        const cutoff = new Date(Date.now() - retention.maxAgeMs);
        audit.purge(cutoff).catch((err) => {
          fastify.log?.warn?.({ err }, "audit retention purge failed");
        });
      }, interval);
      // Don't keep the event loop alive just for this.
      retentionTimer.unref?.();
    }
  }

  // Cleanup on close
  fastify.addHook("onClose", async () => {
    if (retentionTimer) clearInterval(retentionTimer);
    await Promise.all(stores.map((store) => store.close?.()));
  });

  // Auto-audit CRUD operations via hook system
  const autoAuditConfig = opts.autoAudit ?? true;
  if (autoAuditConfig !== false) {
    const defaultOps = ["create", "update", "delete"] as const;
    const isObj = typeof autoAuditConfig === "object";
    const ops = isObj ? (autoAuditConfig.operations ?? defaultOps) : defaultOps;
    const includeResources =
      isObj && autoAuditConfig.include ? new Set(autoAuditConfig.include) : null;
    const excludeResources = new Set(isObj ? (autoAuditConfig.exclude ?? []) : []);
    const perResourceMode = isObj ? autoAuditConfig.perResource === true : false;

    // Validate mutually exclusive options
    if (includeResources && excludeResources.size > 0) {
      fastify.log?.warn?.(
        "Audit autoAudit: both 'include' and 'exclude' specified. Using 'include' (allowlist wins).",
      );
    }

    // Wire hooks after all plugins are registered (onReady) so arc-core is available
    fastify.addHook("onReady", async () => {
      // fastify.arc is declared via module augmentation in arcCorePlugin.ts
      const arc = "arc" in fastify ? fastify.arc : undefined;
      if (!arc?.hooks) {
        fastify.log?.debug?.("Auto-audit skipped: arc-core plugin not registered");
        return;
      }

      // Build the set of opted-in resources for per-resource mode.
      // Read from the resource registry — resources with `audit: true` in defineResource.
      const optedInResources = new Set<string>();
      const operationsByResource = new Map<string, ReadonlyArray<"create" | "update" | "delete">>();
      if (perResourceMode && arc.registry) {
        for (const entry of arc.registry.getAll()) {
          const auditFlag = entry.audit;
          if (!auditFlag) continue;
          optedInResources.add(entry.name);
          // Per-resource operation override (e.g., audit: { operations: ['delete'] })
          if (typeof auditFlag === "object" && auditFlag.operations) {
            operationsByResource.set(entry.name, auditFlag.operations);
          }
        }
      }

      for (const op of ops) {
        arc.hooks.after(
          "*",
          op,
          async (ctx) => {
            // Filter by mode (priority: perResource > include > exclude)
            if (perResourceMode) {
              if (!optedInResources.has(ctx.resource)) return;
              // Per-resource operations override
              const allowedOps = operationsByResource.get(ctx.resource);
              if (allowedOps && !allowedOps.includes(op)) return;
            } else if (includeResources) {
              if (!includeResources.has(ctx.resource)) return;
            } else if (excludeResources.has(ctx.resource)) {
              return;
            }

            const docId = autoAuditExtractId(ctx.result);
            const scope = (ctx.context as Record<string, unknown> | undefined)?._scope;
            const scopedActor = scope
              ? (getUserId(scope as RequestScope) ?? getClientId(scope as RequestScope))
              : undefined;
            const auditCtx: AuditContext = {
              user: ctx.user,
              ...(scopedActor ? { actorId: String(scopedActor) } : {}),
              organizationId: scope ? autoAuditGetOrgId(scope) : undefined,
            };

            try {
              if (op === "create") {
                await audit.create(ctx.resource, docId, autoAuditToPlain(ctx.result), auditCtx);
              } else if (op === "update") {
                await audit.update(
                  ctx.resource,
                  docId,
                  autoAuditToPlain(ctx.meta?.existing),
                  autoAuditToPlain(ctx.result),
                  auditCtx,
                );
              } else if (op === "delete") {
                await audit.delete(ctx.resource, docId, autoAuditToPlain(ctx.result), auditCtx);
              }
            } catch (err) {
              fastify.log?.warn?.({ resource: ctx.resource, op, err }, "Auto-audit failed");
            }
          },
          90,
        ); // Priority 90 — after user hooks, before event hooks at 100
      }

      fastify.log?.debug?.({ ops, exclude: [...excludeResources] }, "Auto-audit hooks registered");
    });
  }

  fastify.log?.debug?.({ stores: stores.map((s) => s.name) }, "Audit plugin enabled");
};

/** {@link AuditLogger} writes with the context bound to one request. */
export interface RequestAuditLogger {
  create: (resource: string, documentId: string, data: Record<string, unknown>) => Promise<void>;
  update: (
    resource: string,
    documentId: string,
    before: Record<string, unknown>,
    after: Record<string, unknown>,
  ) => Promise<void>;
  delete: (resource: string, documentId: string, data: Record<string, unknown>) => Promise<void>;
  restore: (resource: string, documentId: string, data: Record<string, unknown>) => Promise<void>;
  custom: (
    resource: string,
    documentId: string,
    action: string,
    data?: Record<string, unknown>,
  ) => Promise<void>;
}

/** What {@link auditContextOf} reads — a FastifyRequest, or arc's `IRequestContext`. */
function hasIp(request: AuditRequestLike): request is AuditRequestLike & { readonly ip: string } {
  return typeof request.ip === "string";
}

export interface AuditRequestLike {
  readonly scope?: unknown;
  readonly user?: unknown;
  readonly id?: string;
  readonly ip?: string;
  readonly headers?: Record<string, unknown>;
  readonly method?: string;
  readonly url?: string;
  readonly routeOptions?: { readonly url?: string };
  readonly metadata?: unknown;
}

/**
 * The audit context of a request, from its VALIDATED scope: the actor is the scope's user
 * (or service client) and the organization is the scope's active organization.
 */
export function auditContextOf(request: AuditRequestLike): AuditContext {
  const meta = request.metadata as { _scope?: RequestScope } | undefined;
  const scope = meta?._scope ?? (request.scope as RequestScope | undefined);
  const actorId = scope ? (getUserId(scope) ?? getClientId(scope)) : undefined;
  const userAgent = request.headers?.["user-agent"];
  return {
    user: request.user as UserBase | undefined,
    ...(actorId ? { actorId: String(actorId) } : {}),
    organizationId: scope ? autoAuditGetOrgId(scope) : undefined,
    requestId: request.id,
    ipAddress: hasIp(request) ? clientAddress(request) : undefined,
    userAgent: typeof userAgent === "string" ? userAgent : undefined,
    // The route TEMPLATE, never the raw url: ids and query strings stay out of audit rows.
    endpoint:
      request.method && request.routeOptions?.url
        ? `${request.method} ${request.routeOptions.url}`
        : undefined,
  };
}

/** Extract document ID from a result */
function autoAuditExtractId(doc: unknown): string {
  if (!doc || typeof doc !== "object") return "";
  const d = doc as Record<string, unknown>;
  const rawId = d._id ?? d.id;
  return rawId != null ? String(rawId) : "";
}

/** Convert Mongoose doc or plain object to plain object */
function autoAuditToPlain(doc: unknown): Record<string, unknown> {
  if (!doc || typeof doc !== "object") return {};
  if (typeof (doc as Record<string, unknown>).toObject === "function") {
    return (doc as { toObject: () => Record<string, unknown> }).toObject();
  }
  return doc as Record<string, unknown>;
}

/** Extract org ID from scope (avoids importing scope module to prevent circular deps) */
function autoAuditGetOrgId(scope: unknown): string | undefined {
  if (!scope || typeof scope !== "object") return undefined;
  const s = scope as Record<string, unknown>;
  if (s.kind === "member" || s.kind === "elevated") {
    return s.organizationId as string | undefined;
  }
  return undefined;
}

/**
 * Create no-op logger for when audit is disabled
 */
function createNoopLogger(): AuditLogger {
  const noop = async () => {};
  // `_noop: true` is a non-API marker (not on `AuditLogger`) used by
  // `buildResourcePlugin` to detect the "audit plugin registered but disabled"
  // case and warn when a resource declares `audit: true`. The host's call
  // sites use the public methods only.
  return {
    create: noop,
    update: noop,
    delete: noop,
    restore: noop,
    custom: noop,
    forRequest: () => ({ create: noop, update: noop, delete: noop, restore: noop, custom: noop }),
    query: async () => [],
    purge: async () => 0,
    _noop: true,
  } as AuditLogger;
}

export default fp(auditPlugin, {
  name: "arc-audit",
  fastify: "5.x",
  dependencies: ["arc-core"],
});

export { auditPlugin };
