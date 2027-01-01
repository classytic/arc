/**
 * requireQuota — the enforcement half of usage.
 *
 * A `PermissionCheck` factory gating any resource operation, action, or
 * custom route on the actor's period counters: **plans cap speed
 * (`rateLimit.plan`), quotas cap volume, usage counts it** — one actor
 * chain, one store, three knobs.
 *
 * ```typescript
 * permissions: allOf(requireAuth(), requireQuota({ kind: 'export.runs', limit: 50 }))
 *
 * // Plan-aware — same resolver family as rateLimit.plan; `false` = unlimited.
 * requireQuota({ kind: 'ai.tokens', limit: (ctx) => PLAN_QUOTAS[planOf(ctx)] })
 * ```
 *
 * Denial THROWS an `ArcError`: 429, `quota.exceeded`, with
 * `meta: { kind, used, limit, period, resetsAt }` so a client can render
 * "12,400 / 10,000 this month, resets Aug 1" rather than a bare 403.
 *
 * DELIBERATE SEMANTICS:
 * - **Check-then-act.** The gate reads before the operation records, so
 *   concurrent requests at the boundary can both pass. Quotas are approximate
 *   at the margin; exact enforcement needs reservations, which belong to a
 *   payment flow rather than a gate.
 * - **Fail-OPEN** (`onStoreError: 'allow'`). A quota is a business limit, not
 *   a security boundary — a degraded counter store must not take
 *   revenue-generating traffic down. Use `'deny'` for hard-cost endpoints
 *   (LLM proxies). Contrast `isRevoked`, fail-closed BECAUSE it is security.
 * - **A missing plugin is LOUD**: no `fastify.usage` → 500
 *   `quota.meter_missing`. A quota that silently never enforces is worse than
 *   a crash.
 * - **Micro-cache is opt-in** (`cacheTtlMs`, default 0 = always fresh).
 */

import { ExpiringMap } from "../collections/expiringMap.js";
import type { PermissionCheck, PermissionContext } from "../permissions/types.js";
import { ArcError } from "../utils/errors.js";
import type { UsageMeter } from "./usagePlugin.js";

export interface QuotaOptions {
  /** Counter to enforce — `ai.tokens`, `export.runs`, `api.requests`, ... */
  kind: string;
  /**
   * Ceiling for the current period. A number, `false` (unlimited — lets
   * plan tables express "enterprise: false" uniformly), or a sync/async
   * resolver receiving the permission context (plan-aware quotas).
   */
  limit: number | false | ((ctx: PermissionContext) => number | false | Promise<number | false>);
  /**
   * Actor key override. Default: the meter's own chain
   * (org → user → client → `ip:<addr>`), so quota buckets are the same
   * buckets usage writes and rate limits read.
   */
  actorOf?: (ctx: PermissionContext) => string | undefined;
  /**
   * Counter-store failure policy. Default `'allow'` (fail-open — see
   * module header). `'deny'` throws the same 429 shape with
   * `code: 'quota.unavailable'` and status 503.
   */
  onStoreError?: "allow" | "deny";
  /** Memoize summary reads per (actor, kind) for this many ms. Default 0. */
  cacheTtlMs?: number;
}

/** Actors whose count is memoized at once; the oldest is read again. */
const MAX_CACHED_ACTORS = 10_000;

/** First instant of the NEXT period — the "resets at" clients render. */
function periodResetsAt(now: Date): string {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)).toISOString();
}

export function requireQuota(options: QuotaOptions): PermissionCheck {
  const { kind, onStoreError = "allow", cacheTtlMs = 0 } = options;
  const cache = new ExpiringMap<string, number>(MAX_CACHED_ACTORS);

  return async (ctx: PermissionContext) => {
    // requireQuota is inherently HTTP-coupled — the usage meter is decorated on
    // `fastify.server`. On a non-HTTP surface (MCP/jobs) there is no request, so
    // quota can't be metered here; that's a misconfiguration (loud), same as a
    // missing meter.
    const meter = (ctx.request?.server as { usage?: UsageMeter } | undefined)?.usage;
    if (!meter) {
      // Misconfiguration, not a runtime condition — loud, immediately.
      throw new ArcError(
        `requireQuota('${kind}') needs usagePlugin registered on the HTTP surface (no fastify.usage decoration / no request)`,
        { statusCode: 500, code: "quota.meter_missing" },
      );
    }

    const limit = typeof options.limit === "function" ? await options.limit(ctx) : options.limit;
    if (limit === false) return true; // unlimited plan — skip the read entirely

    const actor =
      options.actorOf?.(ctx) ??
      (ctx.request
        ? meter.actorOf(ctx.request as Parameters<UsageMeter["actorOf"]>[0])
        : undefined);
    if (!actor) return true; // no attributable actor → nothing to meter against

    let used: number;
    try {
      const cacheKey = `${actor}\u0000${kind}`;
      const cached = cacheTtlMs > 0 ? cache.get(cacheKey) : undefined;
      used = cached ?? (await meter.summary(actor))[kind] ?? 0;
      if (cached === undefined && cacheTtlMs > 0) cache.set(cacheKey, used, cacheTtlMs);
    } catch (err) {
      if (onStoreError === "deny") {
        throw new ArcError(`Quota check for '${kind}' is unavailable`, {
          statusCode: 503,
          code: "quota.unavailable",
          details: { kind },
        });
      }
      ctx.request?.log?.warn?.(
        { err, kind },
        "[arc-usage] quota read failed — allowing (fail-open)",
      );
      return true;
    }

    if (used >= limit) {
      const now = new Date();
      throw new ArcError(`Quota exceeded for '${kind}': ${used} of ${limit} this period`, {
        statusCode: 429,
        code: "quota.exceeded",
        details: { kind, used, limit, period: meter.period(now), resetsAt: periodResetsAt(now) },
      });
    }
    return true;
  };
}
