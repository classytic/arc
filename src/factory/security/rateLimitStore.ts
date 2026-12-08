/**
 * Shared rate-limit store (`rateLimit.redis` / `rateLimit.store`) behind a bounded call and an
 * outage policy, so a store that is slow or down never hangs or 500s the API.
 *
 * - Warm-up: `onReady` waits (bounded by `warmupMs`) for the store to answer one call, so an
 *   instance takes traffic already connected. A cold first call that outlasted `timeoutMs`
 *   flipped a healthy instance to per-instance counting for `retryAfterMs`: 1.19x the fleet
 *   limit on a cold scale-out (designs/rate-limit-evidence-2026-12.md).
 * - Until the first answer, a call waits `firstCallTimeoutMs`, and a timeout is not an outage.
 * - Every later call waits `timeoutMs`; an error or timeout opens an outage: one warning,
 *   `onStatus`, the store probed every `retryAfterMs`, its first answer closes the outage.
 * - While degraded, `onOutage` (app-wide, or a route's `config.rateLimit.onOutage`) answers:
 *   `memory` counts per instance (`ceil(max / fleetSize)` each), `deny` refuses with 503 +
 *   Retry-After, `allow` lets everything through (one error log per outage).
 *
 * Counts do not carry across a switch. Host guide: docs/production-ops/rate-limit-store.mdx.
 */

import { ARC_ERROR_CODES } from "@classytic/repo-core/errors";
import {
  type BucketPolicy,
  fleetPolicy,
  MemoryBuckets,
  toStoreResult,
} from "../../permissions/rateLimitAlgorithm.js";
import type { RateLimitStoreStatus } from "../../permissions/resourceRateLimit.js";
import type { RateLimitOutageMode } from "../../types/resource/rate-limit.js";
import { bootError } from "../../utils/bootError.js";
import { ArcError } from "../../utils/errors.js";
import {
  type AlgorithmSettings,
  algorithmSettingsOf,
  createAlgorithmStore,
  memoryBucketBackend,
  redisBucketBackend,
  resolveAlgorithmSettings,
} from "./rateLimitBucketStore.js";

export type { RateLimitStoreStatus };

/** `@fastify/rate-limit` store callback. */
type StoreCallback = (err: Error | null, res?: { current: number; ttl: number }) => void;

/** The store contract `@fastify/rate-limit` drives (structural; the plugin's types are not leaked). */
export interface RateLimitStoreLike {
  incr(key: string, cb: StoreCallback, timeWindow: number, max: number): void;
  read?(key: string, cb: StoreCallback, timeWindow: number, max: number): void;
  /** Gives back one slot `incr` took (`{ refund: true }`, `@fastify/rate-limit` >= 11.3). */
  decr?(key: string, cb: StoreCallback, timeWindow: number, max: number): void;
  child(routeOptions: Record<string, unknown>): RateLimitStoreLike;
}

export interface RateLimitStoreFallbackOptions {
  /** Longest a request waits on the shared store before the outage policy answers (ms). Default 250. */
  timeoutMs?: number;
  /** The same bound until the store has answered once since boot (ms). Default 2000. */
  firstCallTimeoutMs?: number;
  /** Longest `ready` waits for the store at boot before starting degraded (ms). Default 5000. */
  warmupMs?: number;
  /** While degraded, how long before the shared store is tried again (ms). Default 5000. */
  retryAfterMs?: number;
  /** Most live keys one fallback counter holds; the oldest is dropped beyond it. Default 10000. */
  capacity?: number;
  /** What answers while the store is down. Default `memory`; a route's `config.rateLimit.onOutage` wins. */
  onOutage?: RateLimitOutageMode;
  /**
   * Instances sharing the limit: in `memory`, each allows `ceil(max / fleetSize)` while degraded
   * (a token bucket splits both its capacity and its refill rate).
   */
  fleetSize?: number;
  /** Called on each switch (`shared` ↔ `fallback`). Must not throw. */
  onStatus?: (status: RateLimitStoreStatus) => void;
}

interface Logger {
  warn(obj: unknown, msg?: string): void;
  info(obj: unknown, msg?: string): void;
  error(obj: unknown, msg?: string): void;
}

const DEFAULT_TIMEOUT_MS = 250;
const DEFAULT_FIRST_CALL_TIMEOUT_MS = 2000;
const DEFAULT_WARMUP_MS = 5000;
const DEFAULT_RETRY_AFTER_MS = 5000;
const DEFAULT_CAPACITY = 10_000;
/** The warm-up call's key (a 1 s window): it runs the incr script, so Redis has it cached. */
const WARMUP_KEY = "arc:warmup";

function positive(name: string, value: number | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  if (!Number.isFinite(value) || value <= 0)
    throw bootError({
      code: "rate-limit-option-invalid",
      message: `[arc] rateLimit.storeFallback.${name} must be a positive number of milliseconds.`,
      fix: `Set ${name} to a positive number, or omit it for the default.`,
    });
  return value;
}

function outageMode(value: unknown, where: string): RateLimitOutageMode {
  if (value === "memory" || value === "deny" || value === "allow") return value;
  throw bootError({
    code: "rate-limit-option-invalid",
    message: `[arc] ${where} must be "memory", "deny" or "allow" (got ${JSON.stringify(value)}).`,
    fix: 'Use "memory", "deny" or "allow".',
  });
}

/** `deny` refuses through the store's error; `skipOnError: true` would let that request through. */
function assertDenyHolds(
  mode: RateLimitOutageMode,
  params: Record<string, unknown>,
  where: string,
) {
  if (mode === "deny" && params.skipOnError === true)
    throw bootError({
      code: "rate-limit-deny-skip-on-error",
      message: `[arc] ${where}: onOutage "deny" cannot be combined with skipOnError: true — @fastify/rate-limit would swallow the refusal and let the request through.`,
      fix: "Drop skipOnError (the store fallback never errors otherwise).",
    });
}

function routeLabel(routeOptions: Record<string, unknown>): string {
  const info = routeOptions.routeInfo as { method?: unknown; url?: unknown } | undefined;
  return info?.url ? `${String(info.method)} ${String(info.url)}` : "a rate limiter";
}

const OUTAGE_MESSAGES: Record<RateLimitOutageMode, string> = {
  memory: "limiting per instance in memory until it answers again",
  deny: "refusing rate-limited requests (503) until it answers again",
  allow: "requests are NOT rate limited until it answers again",
};

/** A `deny` limiter's answer while the store is down: 503, Retry-After = the next probe. */
class RateLimitStoreUnavailableError extends ArcError {
  readonly retryAfter: number;
  /** Fastify's default error handler copies these onto the reply; arc's reads `retryAfter`. */
  readonly headers: Record<string, string>;

  constructor(retryAfterSeconds: number) {
    super("Rate limit cannot be checked right now; retry later.", {
      code: ARC_ERROR_CODES.RATE_LIMIT_UNAVAILABLE,
      statusCode: 503,
      details: { retryAfter: retryAfterSeconds },
    });
    this.name = "RateLimitStoreUnavailableError";
    this.retryAfter = retryAfterSeconds;
    this.headers = { "retry-after": String(retryAfterSeconds) };
  }
}

/** One outage state per app: every route's child store switches together. */
class StoreHealth {
  mode: "shared" | "fallback" = "shared";
  since: Date;
  outages = 0;
  lastError: string | undefined;
  /** The shared store has answered at least once since boot. */
  connected = false;
  private retryAt = 0;
  private probing = false;
  private allowLoggedFor = -1;
  private readonly retryAfterMs: number;
  private readonly log: Logger;
  private readonly onStatus: RateLimitStoreFallbackOptions["onStatus"];
  private readonly now: () => number;
  private readonly appMode: RateLimitOutageMode;

  constructor(
    retryAfterMs: number,
    log: Logger,
    onStatus: RateLimitStoreFallbackOptions["onStatus"],
    now: () => number,
    appMode: RateLimitOutageMode,
  ) {
    this.retryAfterMs = retryAfterMs;
    this.log = log;
    this.onStatus = onStatus;
    this.now = now;
    this.appMode = appMode;
    this.since = new Date(now());
  }

  /** Whether this call goes to the shared store: always when healthy, one probe at a time when degraded. */
  tryShared(): boolean {
    if (this.mode === "shared") return true;
    if (this.probing || this.now() < this.retryAt) return false;
    this.probing = true;
    return true;
  }

  /** Whole seconds until the shared store is tried again, never below 1. */
  retryAfterSeconds(): number {
    return Math.max(1, Math.ceil((this.retryAt - this.now()) / 1000));
  }

  succeeded(): void {
    this.probing = false;
    this.connected = true;
    if (this.mode === "shared") return;
    this.mode = "shared";
    this.since = new Date(this.now());
    this.log.info(
      { outages: this.outages },
      "[arc] rate-limit store recovered: limits are shared across instances again",
    );
    this.report();
  }

  /** `outage: false` = the store has not answered its first call yet (a cold connect, not an outage). */
  failed(err: unknown, outage = true): void {
    this.probing = false;
    this.retryAt = this.now() + this.retryAfterMs;
    if (this.mode === "fallback") return;
    this.mode = "fallback";
    this.since = new Date(this.now());
    if (outage) this.outages++;
    this.lastError = err instanceof Error ? err.message : String(err);
    this.log.warn(
      {
        err: this.lastError,
        retryAfterMs: this.retryAfterMs,
        onOutage: this.appMode,
        ...(outage ? {} : { firstCall: true }),
      },
      `[arc] rate-limit store unavailable: ${OUTAGE_MESSAGES[this.appMode]}`,
    );
    this.report();
  }

  /** An `allow` limiter let a request through unlimited: say so loudly, once per outage. */
  allowing(where: string): void {
    if (this.allowLoggedFor === this.outages) return;
    this.allowLoggedFor = this.outages;
    this.log.error(
      { onOutage: "allow", limiter: where, err: this.lastError },
      "[arc] rate-limit store unavailable and onOutage is 'allow': requests are passing WITHOUT a rate limit until it answers again",
    );
  }

  status(): RateLimitStoreStatus {
    return {
      mode: this.mode,
      since: this.since,
      outages: this.outages,
      ...(this.lastError !== undefined ? { lastError: this.lastError } : {}),
    };
  }

  private report(): void {
    try {
      this.onStatus?.(this.status());
    } catch {
      // A host callback never breaks the limiter.
    }
  }
}

/** Fixed-window counters for one store (route); the oldest key is dropped at capacity. */
class MemoryWindows {
  private readonly windows = new Map<string, { start: number; current: number }>();
  private readonly capacity: number;
  private readonly now: () => number;

  constructor(capacity: number, now: () => number) {
    this.capacity = capacity;
    this.now = now;
  }

  incr(key: string, timeWindow: number): { current: number; ttl: number } {
    const now = this.now();
    let slot = this.windows.get(key);
    if (!slot || slot.start + timeWindow <= now) {
      if (slot) this.windows.delete(key);
      if (this.windows.size >= this.capacity) this.evict(now, timeWindow);
      slot = { start: now, current: 0 };
      this.windows.set(key, slot);
    }
    slot.current++;
    return { current: slot.current, ttl: slot.start + timeWindow - now };
  }

  read(key: string, timeWindow: number): { current: number; ttl: number } {
    const now = this.now();
    const slot = this.windows.get(key);
    if (!slot || slot.start + timeWindow <= now) return { current: 0, ttl: 0 };
    return { current: slot.current, ttl: slot.start + timeWindow - now };
  }

  /** One slot back, floored at zero; the window keeps its start. */
  decr(key: string, timeWindow: number): { current: number; ttl: number } {
    const now = this.now();
    const slot = this.windows.get(key);
    if (!slot || slot.start + timeWindow <= now) return { current: 0, ttl: 0 };
    if (slot.current > 0) slot.current--;
    return { current: slot.current, ttl: slot.start + timeWindow - now };
  }

  private evict(now: number, timeWindow: number): void {
    for (const [key, slot] of this.windows)
      if (slot.start + timeWindow <= now) this.windows.delete(key);
    // Still full of live windows: drop the oldest (Map order is insertion order).
    while (this.windows.size >= this.capacity) {
      const oldest = this.windows.keys().next().value;
      if (oldest === undefined) break;
      this.windows.delete(oldest);
    }
  }
}

/** One instance's share of `max` while degraded: the count is offset so `current > max` past it. */
function fleetShare(
  res: { current: number; ttl: number },
  max: number,
  fleetSize: number | undefined,
): { current: number; ttl: number } {
  if (!fleetSize || fleetSize <= 1 || !Number.isFinite(max) || res.current === 0) return res;
  return { current: res.current + (max - Math.ceil(max / fleetSize)), ttl: res.ttl };
}

/** What every route's store shares: health, bounds, the fleet size. */
interface SharedState {
  readonly health: StoreHealth;
  readonly timeoutMs: number;
  readonly firstCallTimeoutMs: number;
  readonly capacity: number;
  readonly fleetSize: number | undefined;
  readonly now: () => number;
}

/** The degraded answer for one limiter: fixed windows or token buckets, as its shared store counts. */
class LocalCounter {
  private readonly windows: MemoryWindows | undefined;
  private readonly buckets: MemoryBuckets | undefined;
  private readonly burst: number | undefined;
  private readonly fleetSize: number | undefined;

  constructor(settings: AlgorithmSettings | undefined, state: SharedState) {
    this.fleetSize = state.fleetSize;
    if (settings?.algorithm === "token-bucket") {
      this.buckets = new MemoryBuckets(state.capacity, state.now);
      this.burst = settings.burst;
    } else this.windows = new MemoryWindows(state.capacity, state.now);
  }

  incr(key: string, timeWindow: number, max: number) {
    if (this.windows) return fleetShare(this.windows.incr(key, timeWindow), max, this.fleetSize);
    return this.bucket(key, timeWindow, max, "take");
  }

  read(key: string, timeWindow: number, max: number) {
    if (this.windows) return fleetShare(this.windows.read(key, timeWindow), max, this.fleetSize);
    return this.bucket(key, timeWindow, max, "read");
  }

  decr(key: string, timeWindow: number, max: number) {
    if (this.windows) return fleetShare(this.windows.decr(key, timeWindow), max, this.fleetSize);
    return this.bucket(key, timeWindow, max, "refund");
  }

  private bucket(key: string, timeWindow: number, max: number, op: "take" | "read" | "refund") {
    const policy: BucketPolicy = {
      max,
      windowMs: timeWindow,
      ...(this.burst ? { burst: this.burst } : {}),
    };
    const step = (this.buckets as MemoryBuckets).step(key, fleetPolicy(policy, this.fleetSize), op);
    return toStoreResult(step, max);
  }
}

class FallbackStore implements RateLimitStoreLike {
  private readonly memory: LocalCounter;
  private readonly primary: RateLimitStoreLike;
  private readonly state: SharedState;
  private readonly mode: RateLimitOutageMode;
  private readonly where: string;

  constructor(
    primary: RateLimitStoreLike,
    state: SharedState,
    mode: RateLimitOutageMode,
    where: string,
  ) {
    this.primary = primary;
    this.state = state;
    this.mode = mode;
    this.where = where;
    this.memory = new LocalCounter(algorithmSettingsOf(primary), state);
  }

  incr(key: string, cb: StoreCallback, timeWindow: number, max: number): void {
    this.call(
      (done) => this.primary.incr(key, done, timeWindow, max),
      () => this.memory.incr(key, timeWindow, max),
      cb,
      timeWindow,
      max,
    );
  }

  read(key: string, cb: StoreCallback, timeWindow: number, max: number): void {
    const read = this.primary.read;
    if (typeof read !== "function") {
      cb(new Error("The configured rate-limit store does not implement a `read` method"));
      return;
    }
    this.call(
      (done) => read.call(this.primary, key, done, timeWindow, max),
      () => this.memory.read(key, timeWindow, max),
      cb,
      timeWindow,
      max,
    );
  }

  decr(key: string, cb: StoreCallback, timeWindow: number, max: number): void {
    const decr = this.primary.decr;
    if (typeof decr !== "function") {
      cb(new Error("The configured rate-limit store does not implement a `decr` method"));
      return;
    }
    this.call(
      (done) => decr.call(this.primary, key, done, timeWindow, max),
      () => this.memory.decr(key, timeWindow, max),
      cb,
      timeWindow,
      max,
      true,
    );
  }

  child(routeOptions: Record<string, unknown>): RateLimitStoreLike {
    const where = routeLabel(routeOptions);
    const mode =
      routeOptions.onOutage === undefined
        ? this.mode
        : outageMode(routeOptions.onOutage, `config.rateLimit.onOutage on ${where}`);
    assertDenyHolds(mode, routeOptions, where);
    return new FallbackStore(this.primary.child(routeOptions), this.state, mode, where);
  }

  /**
   * The answer while the shared store cannot give one. A refund gates nothing: under `deny` or
   * `allow` it is a no-op (the shared count it would lower is unreachable), never a 503.
   */
  private degraded(
    local: () => { current: number; ttl: number },
    cb: StoreCallback,
    timeWindow: number,
    max: number,
    refund: boolean,
  ): void {
    const { health } = this.state;
    if (refund && this.mode !== "memory") {
      cb(null, { current: 0, ttl: 0 });
      return;
    }
    if (this.mode === "deny") {
      cb(new RateLimitStoreUnavailableError(health.retryAfterSeconds()));
      return;
    }
    if (this.mode === "allow") {
      health.allowing(this.where);
      cb(null, { current: 0, ttl: timeWindow });
      return;
    }
    cb(null, local());
  }

  private call(
    shared: (done: StoreCallback) => void,
    local: () => { current: number; ttl: number },
    cb: StoreCallback,
    timeWindow: number,
    max: number,
    refund = false,
  ): void {
    const { health } = this.state;
    if (!health.tryShared()) {
      this.degraded(local, cb, timeWindow, max, refund);
      return;
    }
    const firstCall = !health.connected && health.mode === "shared";
    const limitMs = firstCall ? this.state.firstCallTimeoutMs : this.state.timeoutMs;
    let settled = false;
    let timedOut = false;
    const settle = (err: unknown, res?: { current: number; ttl: number }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err || !res) {
        health.failed(
          err ?? new Error("rate-limit store returned no result"),
          !(firstCall && timedOut),
        );
        this.degraded(local, cb, timeWindow, max, refund);
        return;
      }
      health.succeeded();
      cb(null, res);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      settle(new Error(`rate-limit store did not answer within ${limitMs} ms`));
    }, limitMs);
    timer.unref?.();
    try {
      shared((err, res) => settle(err, res));
    } catch (err) {
      settle(err);
    }
  }
}

/** The wrapped store class, plus the boot warm-up and the status reader. */
export interface FallbackStoreRuntime {
  readonly Store: new (params: Record<string, unknown>) => RateLimitStoreLike;
  /** Resolves once the store answered, or after `warmupMs` with the instance degraded. Never throws. */
  warmup(ping?: () => Promise<unknown>): Promise<void>;
  status(): RateLimitStoreStatus;
  readonly warmupMs: number;
}

/**
 * Build the `@fastify/rate-limit` `store` class that wraps `createPrimary` (called with the
 * plugin's global params, as the plugin would construct a store) in the fallback.
 */
export function createFallbackStore(
  createPrimary: (params: Record<string, unknown>) => RateLimitStoreLike,
  options: RateLimitStoreFallbackOptions & { log: Logger; now?: () => number },
): FallbackStoreRuntime {
  const timeoutMs = positive("timeoutMs", options.timeoutMs, DEFAULT_TIMEOUT_MS);
  const firstCallTimeoutMs = positive(
    "firstCallTimeoutMs",
    options.firstCallTimeoutMs,
    Math.max(DEFAULT_FIRST_CALL_TIMEOUT_MS, timeoutMs),
  );
  const warmupMs = positive("warmupMs", options.warmupMs, DEFAULT_WARMUP_MS);
  const retryAfterMs = positive("retryAfterMs", options.retryAfterMs, DEFAULT_RETRY_AFTER_MS);
  const capacity = positive("capacity", options.capacity, DEFAULT_CAPACITY);
  const { fleetSize } = options;
  if (fleetSize !== undefined && (!Number.isSafeInteger(fleetSize) || fleetSize < 1))
    throw bootError({
      code: "rate-limit-option-invalid",
      message: "[arc] rateLimit.storeFallback.fleetSize must be a positive integer.",
      fix: "Set fleetSize to the number of instances sharing the store, or omit it.",
    });
  const appMode =
    options.onOutage === undefined
      ? "memory"
      : outageMode(options.onOutage, "rateLimit.storeFallback.onOutage");
  const now = options.now ?? Date.now;
  const health = new StoreHealth(retryAfterMs, options.log, options.onStatus, now, appMode);
  const state: SharedState = {
    health,
    timeoutMs,
    firstCallTimeoutMs,
    capacity,
    fleetSize,
    now,
  };
  let root: RateLimitStoreLike | undefined;

  // A class (the plugin calls `new Store(globalParams)`); `child` returns plain instances.
  const Store = class SharedStoreWithFallback extends FallbackStore {
    constructor(params: Record<string, unknown>) {
      assertDenyHolds(appMode, params, "rateLimit");
      const primary = createPrimary(params);
      super(primary, state, appMode, "the app-wide limit");
      root ??= primary;
    }
  } as unknown as new (
    params: Record<string, unknown>,
  ) => RateLimitStoreLike;

  async function warmup(ping?: () => Promise<unknown>): Promise<void> {
    const primary = root;
    if (!primary || health.connected) return;
    const probe = (async () => {
      if (ping) await ping();
      await new Promise<void>((resolve, reject) => {
        try {
          primary.incr(
            WARMUP_KEY,
            (err, res) =>
              err || !res
                ? reject(err ?? new Error("rate-limit store returned no result"))
                : resolve(),
            1000,
            1,
          );
        } catch (err) {
          reject(err);
        }
      });
    })();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const outcome = await Promise.race([
      probe.then(
        () => "ok" as const,
        (err: unknown) => (err instanceof Error ? err : new Error(String(err))),
      ),
      new Promise<"timeout">((resolve) => {
        timer = setTimeout(() => resolve("timeout"), warmupMs);
      }),
    ]);
    clearTimeout(timer);
    if (outcome === "ok") {
      health.succeeded();
      return;
    }
    health.failed(
      outcome === "timeout"
        ? new Error(`rate-limit store did not answer within warmupMs (${warmupMs} ms) at boot`)
        : outcome,
    );
    // A late answer still counts: it closes the outage the warm-up opened.
    if (outcome === "timeout") probe.then(() => health.succeeded()).catch(() => {});
  }

  return { Store, warmup, status: () => health.status(), warmupMs };
}

/** `@fastify/rate-limit`'s own stores (no `exports` map in the package, so their files are reachable). */
type RedisStoreCtor = new (
  continueExceeding: unknown,
  exponentialBackoff: unknown,
  redis: unknown,
  nameSpace?: unknown,
) => RateLimitStoreLike;
type LocalStoreCtor = new (
  continueExceeding: unknown,
  exponentialBackoff: unknown,
  cache?: unknown,
) => RateLimitStoreLike;

const REDIS_STORE_SPECIFIER = "@fastify/rate-limit/store/RedisStore.js";
const LOCAL_STORE_SPECIFIER = "@fastify/rate-limit/store/LocalStore.js";
/** `@fastify/rate-limit`'s RedisStore key prefix when `nameSpace` is unset. */
const PLUGIN_NAMESPACE = "fastify-rate-limit-";

async function loadStore<T>(specifier: string): Promise<T> {
  const mod = (await import(specifier)) as { default?: T } & T;
  const ctor = mod.default ?? mod;
  if (typeof ctor !== "function")
    throw new Error(`[arc] ${specifier} did not export the store constructor`);
  return ctor;
}

const loadRedisStore = () => loadStore<RedisStoreCtor>(REDIS_STORE_SPECIFIER);
const loadLocalStore = () => loadStore<LocalStoreCtor>(LOCAL_STORE_SPECIFIER);

/** Built rate-limit options, plus the warm-up and status reader when a shared store is wrapped. */
export interface RateLimitStoreSetup {
  readonly options: Record<string, unknown>;
  /** A shared store (`redis` / `store`) is configured: counts hold across instances. */
  readonly shared: boolean;
  /** Await in `onReady`: the store answers before the instance takes traffic (bounded, never throws). */
  readonly warmup?: () => Promise<void>;
  readonly status?: () => RateLimitStoreStatus;
}

/** `new Store(params)` for the plugin, over a factory (a constructor may return an object). */
function asStoreClass(
  create: (params: Record<string, unknown>) => RateLimitStoreLike,
): new (
  params: Record<string, unknown>,
) => RateLimitStoreLike {
  return function ArcRateLimitStore(params: Record<string, unknown>) {
    return create(params);
  } as unknown as new (
    params: Record<string, unknown>,
  ) => RateLimitStoreLike;
}

/**
 * Build the plugin's `store`: arc's algorithm store (`algorithm` / `burst`) over the shared store
 * or, without one, over the plugin's LocalStore and an in-memory bucket. A shared store is wrapped
 * in the fallback unless `storeFallback: false`. `algorithm`, `burst` and `storeFallback` never
 * reach the plugin. `pluginTimeoutMs` bounds `warmupMs`: Fastify fails boot on an `onReady` hook
 * that outlasts it.
 */
export async function applyRateLimitStoreFallback(
  opts: Record<string, unknown>,
  log: Logger,
  deps: {
    loadRedisStore?: () => Promise<RedisStoreCtor>;
    now?: () => number;
    pluginTimeoutMs?: number;
  } = {},
): Promise<RateLimitStoreSetup> {
  const { storeFallback, algorithm, burst, ...rest } = opts as Record<string, unknown> & {
    storeFallback?: RateLimitStoreFallbackOptions | false;
  };
  const app = resolveAlgorithmSettings({ ...rest, algorithm, burst });
  const shared = rest.store != null || rest.redis != null;

  let base: Record<string, unknown>;
  let createPrimary: (params: Record<string, unknown>) => RateLimitStoreLike;
  let ping: (() => Promise<unknown>) | undefined;
  if (rest.store != null) {
    const Store = rest.store as new (params: Record<string, unknown>) => RateLimitStoreLike;
    base = rest;
    createPrimary = createAlgorithmStore((params) => new Store(params), undefined, app);
  } else if (rest.redis != null) {
    const { redis, nameSpace, ...withoutRedis } = rest;
    const RedisStore = await (deps.loadRedisStore ?? loadRedisStore)();
    base = withoutRedis;
    createPrimary = createAlgorithmStore(
      (params) =>
        new RedisStore(params.continueExceeding, params.exponentialBackoff, redis, nameSpace),
      redisBucketBackend(
        redis as Parameters<typeof redisBucketBackend>[0],
        typeof nameSpace === "string" ? nameSpace : PLUGIN_NAMESPACE,
      ),
      app,
    );
    const client = redis as { ping?: () => Promise<unknown> };
    if (typeof client.ping === "function")
      ping = () => client.ping?.call(redis) as Promise<unknown>;
  } else {
    const { cache, ...withoutCache } = rest;
    const LocalStore = await loadLocalStore();
    base = withoutCache;
    createPrimary = createAlgorithmStore(
      (params) => new LocalStore(params.continueExceeding, params.exponentialBackoff, cache),
      memoryBucketBackend(typeof cache === "number" ? cache : undefined, deps.now),
      app,
    );
  }
  if (!shared || storeFallback === false)
    return { options: { ...base, store: asStoreClass(createPrimary) }, shared };

  const runtime = createFallbackStore(createPrimary, {
    ...(storeFallback ?? {}),
    log,
    ...(deps.now ? { now: deps.now } : {}),
  });
  const pluginTimeout = deps.pluginTimeoutMs;
  if (pluginTimeout !== undefined && pluginTimeout > 0 && runtime.warmupMs >= pluginTimeout)
    throw bootError({
      code: "rate-limit-warmup-exceeds-plugin-timeout",
      message: `[arc] rateLimit.storeFallback.warmupMs (${runtime.warmupMs}) must be below pluginTimeout (${pluginTimeout}): Fastify fails boot on an onReady hook that outlasts it, and a slow store must never fail boot.`,
      fix: "Lower warmupMs or raise createApp({ pluginTimeout }).",
    });
  return {
    options: { ...base, store: runtime.Store },
    shared,
    warmup: () => runtime.warmup(ping),
    status: runtime.status,
  };
}
