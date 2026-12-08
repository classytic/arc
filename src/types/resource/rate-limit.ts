/**
 * Resource-level rate-limit shape — shared by `ResourceConfig.rateLimit`
 * and per-route `RouteDefinition.rateLimit` overrides.
 */

/**
 * What answers while the shared rate-limit store is down: `memory` counts per instance,
 * `deny` refuses with 503 + Retry-After, `allow` applies no limit (logged once per outage).
 */
export type RateLimitOutageMode = "memory" | "deny" | "allow";

/** `fixed` window (default) or `token-bucket` (GCRA: `burst` capacity, `max` per window refill). */
export type RateLimitAlgorithm = "fixed" | "token-bucket";

export interface RateLimitConfig {
  /** Maximum number of requests allowed within the time window */
  max: number;
  /** Time window for rate limiting (e.g., '1 minute', '15 seconds') */
  timeWindow: string;
  /**
   * This limit's answer while the shared store is down; absent = the app's
   * `rateLimit.storeFallback.onOutage` (default `memory`). Use `deny` for limits that guard
   * money or sends (OTP/SMS, paid quotas, payment attempts).
   */
  onOutage?: RateLimitOutageMode;
  /** Overrides the app's `rateLimit.algorithm` for this limit. */
  algorithm?: RateLimitAlgorithm;
  /** Token-bucket capacity (most calls back to back); default `max`. `token-bucket` only. */
  burst?: number;
}
