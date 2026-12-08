/**
 * Security-plugin option shapes — CORS / Helmet / rate-limit config for
 * `createApp()`, including plan-aware rate limiting.
 */

import type { RateLimitStoreStatus } from "../../permissions/resourceRateLimit.js";
import type { RateLimitAlgorithm, RateLimitOutageMode } from "../../types/resource/rate-limit.js";

// These types are inlined to avoid forcing consumers to install optional peer deps.
// @fastify/cors, @fastify/helmet, @fastify/rate-limit are optional — their types
// should not leak into our declaration files.

export type CorsOptions = Record<string, unknown> & {
  origin?: unknown;
  credentials?: boolean;
  methods?: string[];
  allowedHeaders?: string[];
};
export type HelmetOptions = Record<string, unknown>;
export type RateLimitOpts = Record<string, unknown> & {
  max?: number;
  timeWindow?: string | number;
  /**
   * `fixed` (default): `@fastify/rate-limit`'s fixed window, which admits up to 2x `max` across
   * a window edge. `token-bucket`: `max` per `timeWindow` is the refill rate and `burst` the
   * capacity, with no edge burst; computed as GCRA on the Redis clock (one key, one call).
   * A route's `config.rateLimit.algorithm` overrides it. Refused with `store`,
   * `continueExceeding`, `exponentialBackoff` or `ban`. Design: designs/rate-limit-token-bucket.md.
   */
  algorithm?: RateLimitAlgorithm;
  /** Token-bucket capacity: the most calls admitted back to back. Default `max`. */
  burst?: number;
  /**
   * Path patterns to exempt from rate limiting. Supports exact match
   * (`/health`) or prefix match with trailing `*` (`/api/auth/*`).
   *
   * Implemented by synthesising a `@fastify/rate-limit` `allowList`
   * function. When combined with a user-supplied `allowList`, both
   * are OR-ed together (path OR ip/custom match skips the limit).
   *
   * Use this for endpoints that are hit frequently but independently
   * of user traffic — session heartbeat, webhooks, health probes.
   */
  skipPaths?: string[];
  /**
   * Early per-IP ceiling that rides alongside arc's DEFAULT key (per signed-in user, per
   * IP when anonymous, at `preHandler`). Counted at `onRequest`, before auth and body
   * parsing, so floods and unmatched routes are still bounded. Default
   * `max(2000, 20 × max)` per `timeWindow`. A number sets it; `false` drops it. Ignored
   * when the host supplies `keyGenerator` or `plan` (no ceiling is added then).
   */
  ipCeiling?: number | false;
  /**
   * Plan-aware limits (2.22) — resolve the caller's plan per request and
   * apply that plan's ceiling instead of the global `max`:
   *
   * ```typescript
   * rateLimit: {
   *   timeWindow: '1 minute',
   *   plan: {
   *     resolve: (req) => lookupPlan(req),            // 'free' | 'pro' | ...
   *     limits: { free: { max: 60 }, pro: { max: 1000 }, enterprise: false },
   *     default: 'free',
   *   },
   * }
   * ```
   *
   * `false` = effectively unlimited. When `plan` is set and no
   * `keyGenerator` is supplied, arc defaults to the tenant key chain
   * (org → user → client → IP) so buckets follow actors, not addresses.
   *
   * Timing caveat: the limiter runs before route-level auth, so
   * `req.scope` may be unresolved for token-authenticated calls —
   * `resolve` receives the RAW request and may need to derive the plan
   * from its own header/token/session lookup. Same caveat as
   * `createTenantKeyGenerator`'s IP fallback (documented there).
   */
  plan?: RateLimitPlanConfig;
  /**
   * The SHARED store (`redis` / `store`) behind a bounded call and an outage policy (on whenever
   * a shared store is configured). `ready` waits up to `warmupMs` for the store to answer, so
   * an instance takes traffic connected; then every call is bounded (`firstCallTimeoutMs`
   * until the first answer, `timeoutMs` after), and an error or timeout opens an outage that
   * `onOutage` answers until a probe (every `retryAfterMs`) gets through. `onStatus` reports
   * each switch. `false` = `@fastify/rate-limit`'s own behaviour (`skipOnError`).
   * Guide: docs/production-ops/rate-limit-store.mdx.
   */
  storeFallback?:
    | false
    | {
        /** Per-call bound once the store has answered (ms). Default 250. */
        timeoutMs?: number;
        /** Per-call bound until the store first answers; a timeout then is not an outage (ms). Default 2000. */
        firstCallTimeoutMs?: number;
        /** Longest `ready` waits for the store; past it the instance starts degraded (ms). Default 5000. */
        warmupMs?: number;
        /** While degraded, the interval between probes of the store (ms). Default 5000. */
        retryAfterMs?: number;
        /** Most live keys per fallback counter; the oldest is dropped beyond it. Default 10000. */
        capacity?: number;
        /**
         * The answer while the store is down. `memory` (default): per-instance counters;
         * `deny`: 503 + Retry-After; `allow`: no limit, one error log per outage. A route's
         * `rateLimit.onOutage` wins over this.
         */
        onOutage?: RateLimitOutageMode;
        /** Instances sharing the limit: under `memory`, each allows `ceil(max / fleetSize)` while degraded. */
        fleetSize?: number;
        onStatus?: (status: RateLimitStoreStatus) => void;
      };
};

/** Plan-aware rate limiting (2.22) — see `rateLimit.plan` on CreateAppOptions. */
export interface RateLimitPlanConfig {
  /**
   * Name the caller's plan from the raw request. Return `undefined` to
   * fall back to `default`. Sync or async; a throwing resolver also
   * falls back (limits must fail-safe, not fail-open to unlimited).
   */
  resolve: (
    req: import("fastify").FastifyRequest,
  ) => string | undefined | Promise<string | undefined>;
  /** Per-plan ceilings within the shared `timeWindow`. `false` = effectively unlimited. */
  limits: Record<string, { max: number } | false>;
  /** Plan used when `resolve` returns undefined/unknown or throws. Default: fall back to the global `max`. */
  default?: string;
}
