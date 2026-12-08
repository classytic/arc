/**
 * The store arc hands `@fastify/rate-limit`: one class that answers each limiter with the
 * algorithm it asked for. `fixed` goes to the plugin's own store (RedisStore, LocalStore or the
 * host's `store`); `token-bucket` goes to a bucket in Redis (keys under `${nameSpace}tb:`,
 * never a fixed-window key) or in memory when no shared store is configured.
 *
 * The app's `algorithm` / `burst` are captured here: the plugin copies only the options it
 * knows into its global params, while a route's `config.rateLimit` (and `createRateLimit`
 * options) reach `child(params)` whole.
 */

import {
  type BucketOp,
  type BucketPolicy,
  type BucketRedisClient,
  type BucketStep,
  defineBucketCommand,
  MemoryBuckets,
  RATE_LIMIT_ALGORITHMS,
  type RateLimitAlgorithm,
  runRedisBucket,
  toStoreResult,
} from "../../permissions/rateLimitAlgorithm.js";
import { bootError } from "../../utils/bootError.js";
import type { RateLimitStoreLike } from "./rateLimitStore.js";

type StoreCallback = Parameters<RateLimitStoreLike["incr"]>[1];

/** What one limiter counts with. */
export interface AlgorithmSettings {
  readonly algorithm: RateLimitAlgorithm;
  /** Bucket capacity (token-bucket only); absent = the limiter's `max`. */
  readonly burst?: number;
}

/** Where buckets live: Redis (server clock) or this process. */
export interface BucketBackend {
  readonly shared: boolean;
  step(
    key: string,
    policy: BucketPolicy,
    op: BucketOp,
    cb: (err: Error | null, step?: BucketStep) => void,
  ): void;
}

export function memoryBucketBackend(capacity?: number, now?: () => number): BucketBackend {
  const buckets = new MemoryBuckets(capacity, now);
  return {
    shared: false,
    step: (key, policy, op, cb) => cb(null, buckets.step(key, policy, op)),
  };
}

export function redisBucketBackend(redis: BucketRedisClient, nameSpace: string): BucketBackend {
  defineBucketCommand(redis);
  const prefix = `${nameSpace}tb:`;
  return {
    shared: true,
    step: (key, policy, op, cb) => runRedisBucket(redis, `${prefix}${key}`, policy, op, cb),
  };
}

function where(params: Record<string, unknown>): string {
  const info = params.routeInfo as { method?: unknown; url?: unknown } | undefined;
  return info?.url ? `config.rateLimit on ${String(info.method)} ${String(info.url)}` : "rateLimit";
}

function refuse(message: string, fix: string): never {
  throw bootError({ code: "rate-limit-option-invalid", message: `[arc] ${message}`, fix });
}

/**
 * Validate and resolve the algorithm a limiter uses. `params` is the app's `rateLimit` (with
 * `inherited` undefined) or a route's merged params (inheriting the app's settings). Options with
 * no bucket meaning refuse rather than run as something else.
 */
export function resolveAlgorithmSettings(
  params: Record<string, unknown>,
  inherited?: AlgorithmSettings,
): AlgorithmSettings {
  const at = where(params);
  const raw = params.algorithm;
  if (raw !== undefined && !RATE_LIMIT_ALGORITHMS.includes(raw as RateLimitAlgorithm))
    refuse(
      `${at}.algorithm must be ${RATE_LIMIT_ALGORITHMS.map((a) => `"${a}"`).join(" or ")} (got ${JSON.stringify(raw)}).`,
      'Use "fixed" (the default) or "token-bucket".',
    );
  const algorithm = (raw as RateLimitAlgorithm | undefined) ?? inherited?.algorithm ?? "fixed";
  const burst =
    params.burst !== undefined
      ? params.burst
      : raw === undefined || raw === inherited?.algorithm
        ? inherited?.burst
        : undefined;
  if (
    burst !== undefined &&
    (typeof burst !== "number" || !Number.isSafeInteger(burst) || burst <= 0)
  )
    refuse(
      `${at}.burst must be a positive integer.`,
      "Set burst to the bucket capacity, or omit it (capacity = max).",
    );
  if (algorithm === "fixed") {
    if (params.burst !== undefined)
      refuse(
        `${at}.burst only applies to algorithm "token-bucket"; a fixed window has no burst setting.`,
        'Add algorithm: "token-bucket", or drop burst.',
      );
    return { algorithm };
  }
  for (const option of ["continueExceeding", "exponentialBackoff"] as const)
    if (params[option] === true)
      refuse(
        `${at}: ${option} has no meaning for algorithm "token-bucket" (a bucket refills at its rate; a refused call spends nothing).`,
        `Drop ${option}, or keep algorithm "fixed".`,
      );
  if (typeof params.ban === "number" && params.ban >= 0)
    refuse(
      `${at}: ban cannot be combined with algorithm "token-bucket" (a refused call is never counted past max, so the ban would never trigger).`,
      'Drop ban, or keep algorithm "fixed".',
    );
  return burst === undefined ? { algorithm } : { algorithm, burst: burst as number };
}

/** The route part of a key, as `@fastify/rate-limit`'s RedisStore builds it. */
function routePrefix(params: Record<string, unknown>): string {
  const info = params.routeInfo as { method?: unknown; url?: unknown } | undefined;
  return info ? `${String(info.method)}${String(info.url)}-` : "";
}

const SETTINGS = Symbol.for("arc.rateLimit.algorithmSettings");

/** The algorithm a store built here answers with (the fallback picks its memory counter by it). */
export function algorithmSettingsOf(store: RateLimitStoreLike): AlgorithmSettings | undefined {
  return Reflect.get(store, SETTINGS) as AlgorithmSettings | undefined;
}

class AlgorithmStore implements RateLimitStoreLike {
  readonly [SETTINGS]: AlgorithmSettings;
  private readonly fixed: RateLimitStoreLike;
  private readonly bucket: BucketBackend | undefined;
  private readonly prefix: string;

  constructor(
    fixed: RateLimitStoreLike,
    bucket: BucketBackend | undefined,
    settings: AlgorithmSettings,
    prefix: string,
  ) {
    this.fixed = fixed;
    this.bucket = bucket;
    this[SETTINGS] = settings;
    this.prefix = prefix;
  }

  incr(key: string, cb: StoreCallback, timeWindow: number, max: number): void {
    if (this[SETTINGS].algorithm === "fixed") {
      this.fixed.incr(key, cb, timeWindow, max);
      return;
    }
    this.bucketCall(key, "take", cb, timeWindow, max);
  }

  read(key: string, cb: StoreCallback, timeWindow: number, max: number): void {
    if (this[SETTINGS].algorithm === "fixed") {
      if (typeof this.fixed.read !== "function") {
        cb(new Error("The configured rate-limit store does not implement a `read` method"));
        return;
      }
      this.fixed.read(key, cb, timeWindow, max);
      return;
    }
    this.bucketCall(key, "read", cb, timeWindow, max);
  }

  decr(key: string, cb: StoreCallback, timeWindow: number, max: number): void {
    if (this[SETTINGS].algorithm === "fixed") {
      if (typeof this.fixed.decr !== "function") {
        cb(new Error("The configured rate-limit store does not implement a `decr` method"));
        return;
      }
      this.fixed.decr(key, cb, timeWindow, max);
      return;
    }
    this.bucketCall(key, "refund", cb, timeWindow, max);
  }

  child(params: Record<string, unknown>): RateLimitStoreLike {
    const settings = resolveAlgorithmSettings(params, this[SETTINGS]);
    if (settings.algorithm === "token-bucket" && !this.bucket)
      refuse(
        `${where(params)}: algorithm "token-bucket" needs arc's own store, and rateLimit.store is a custom store.`,
        'Pass rateLimit.redis (arc builds both stores on it), or keep algorithm "fixed".',
      );
    return new AlgorithmStore(
      this.fixed.child(params),
      this.bucket,
      settings,
      `${this.prefix}${routePrefix(params)}`,
    );
  }

  private bucketCall(
    key: string,
    op: BucketOp,
    cb: StoreCallback,
    timeWindow: number,
    max: number,
  ): void {
    const bucket = this.bucket;
    if (!bucket) {
      cb(new Error("[arc] rate-limit: no bucket store is configured"));
      return;
    }
    const { burst } = this[SETTINGS];
    const policy: BucketPolicy = { max, windowMs: timeWindow, ...(burst ? { burst } : {}) };
    bucket.step(`${this.prefix}${key}`, policy, op, (err, step) =>
      err || !step
        ? cb(err ?? new Error("rate-limit bucket returned no result"))
        : cb(null, toStoreResult(step, max)),
    );
  }
}

/**
 * The plugin's `store` class: `new Store(globalParams)` builds the app-wide store, every
 * `child` resolves its own algorithm. `fixed` builds the plugin's fixed-window store for the
 * same params; `bucket` is undefined when the host supplied its own `store`.
 */
export function createAlgorithmStore(
  fixed: (params: Record<string, unknown>) => RateLimitStoreLike,
  bucket: BucketBackend | undefined,
  app: AlgorithmSettings,
): (params: Record<string, unknown>) => RateLimitStoreLike {
  if (app.algorithm === "token-bucket" && !bucket)
    refuse(
      'rateLimit.algorithm "token-bucket" cannot be combined with rateLimit.store: arc builds the bucket store itself.',
      'Pass rateLimit.redis instead of store, or keep algorithm "fixed".',
    );
  return (params) => new AlgorithmStore(fixed(params), bucket, app, "");
}
