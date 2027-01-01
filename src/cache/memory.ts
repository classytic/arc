import { evictToSize } from "../collections/boundedMap.js";
import { type Clock, systemClock } from "../collections/expiringMap.js";
import type { CacheLogger, CacheStats, CacheStore } from "./interface.js";

interface MemoryEntry<TValue> {
  value: TValue;
  size: number;
  expiresAt: number;
}

export interface MemoryCacheStoreOptions {
  /** Default TTL in seconds (default: 60) */
  defaultTtlSeconds?: number;
  /** Hard upper bound for entries (default: 1000) */
  maxEntries?: number;
  /** Background cleanup interval in milliseconds (default: 30_000) */
  cleanupIntervalMs?: number;
  /**
   * Maximum serialized entry size in bytes (default: 256 KiB).
   * Oversized entries are skipped to prevent memory pressure.
   */
  maxEntryBytes?: number;
  /**
   * Total budget in bytes (default: 50 MiB), counted as serialized value
   * bytes plus key bytes — an estimate of payload, NOT a heap limit (Map
   * and object overhead are not counted). When exceeded, LRU entries are
   * evicted until usage drops to the watermark. Set to 0 to disable (rely
   * on maxEntries only).
   */
  maxMemoryBytes?: number;
  /**
   * Eviction watermark as fraction of maxMemoryBytes (default: 0.9).
   * When memory exceeds budget, evict until usage drops to budget * watermark.
   */
  evictionWatermark?: number;
  /** Logger for warnings/errors (default: console) */
  logger?: CacheLogger;
  /** The time, in ms. A test passes its own. */
  now?: Clock;
}

/**
 * In-memory LRU+TTL cache store with hard entry cap and memory budget.
 * - LRU eviction when `maxEntries` or `maxMemoryBytes` is reached
 * - TTL expiration on read + periodic cleanup
 * - Entry size guard to avoid runaway memory usage
 * - Stats tracking for observability
 */
export class MemoryCacheStore<TValue = unknown> implements CacheStore<TValue> {
  readonly name = "memory-cache";

  private readonly cache = new Map<string, MemoryEntry<TValue>>();
  private readonly defaultTtlSeconds: number;
  private readonly maxEntries: number;
  private readonly maxEntryBytes: number;
  private readonly maxMemoryBytes: number;
  private readonly evictionWatermark: number;
  private readonly logger: CacheLogger;
  private readonly now: Clock;
  private readonly cleanupTimer: ReturnType<typeof setInterval>;

  private currentBytes = 0;
  private _hits = 0;
  private _misses = 0;
  private _evictions = 0;

  constructor(options: MemoryCacheStoreOptions = {}) {
    this.defaultTtlSeconds = finite("defaultTtlSeconds", options.defaultTtlSeconds ?? 60);
    this.maxEntries = clamp("maxEntries", options.maxEntries ?? 1000, 1, 100_000);
    this.maxEntryBytes = clamp(
      "maxEntryBytes",
      options.maxEntryBytes ?? 256 * 1024,
      1024,
      10 * 1024 * 1024,
    );
    this.maxMemoryBytes = clamp(
      "maxMemoryBytes",
      options.maxMemoryBytes ?? 50 * 1024 * 1024,
      0,
      Number.MAX_SAFE_INTEGER,
    );
    this.evictionWatermark = clamp("evictionWatermark", options.evictionWatermark ?? 0.9, 0.5, 1);
    this.logger = options.logger ?? console;
    this.now = options.now ?? systemClock;

    const cleanupIntervalMs = clamp(
      "cleanupIntervalMs",
      options.cleanupIntervalMs ?? 30_000,
      1000,
      10 * 60 * 1000,
    );
    this.cleanupTimer = setInterval(() => this.cleanupExpired(), cleanupIntervalMs);
    if (this.cleanupTimer.unref) this.cleanupTimer.unref();
  }

  async get(key: string): Promise<TValue | undefined> {
    const entry = this.cache.get(key);
    if (!entry) {
      this._misses++;
      return undefined;
    }

    if (entry.expiresAt <= this.now()) {
      this.removeEntry(key, entry);
      this._misses++;
      return undefined;
    }

    // LRU refresh: move to most-recent position
    this.cache.delete(key);
    this.cache.set(key, entry);
    this._hits++;
    return entry.value;
  }

  async set(key: string, value: TValue, ttlSeconds?: number): Promise<void> {
    const effectiveTtlSeconds = ttlSeconds ?? this.defaultTtlSeconds;
    if (!Number.isFinite(effectiveTtlSeconds) || effectiveTtlSeconds <= 0) return;
    const ttlMs = effectiveTtlSeconds * 1000;

    const valueBytes = this.estimateSize(value);
    if (valueBytes > this.maxEntryBytes) {
      this.logger.warn(
        `[MemoryCacheStore] Skipping oversized entry for key '${key}' (${valueBytes} bytes > ${this.maxEntryBytes} bytes)`,
      );
      return;
    }
    const size = valueBytes + keyBytes(key);

    // Remove existing entry first (adjust bytes)
    const existing = this.cache.get(key);
    if (existing) {
      this.currentBytes -= existing.size;
      this.cache.delete(key);
    }

    this.cache.set(key, { value, size, expiresAt: this.now() + ttlMs });
    this.currentBytes += size;
    this.enforceLimits();
  }

  async delete(key: string): Promise<void> {
    const entry = this.cache.get(key);
    if (entry) this.removeEntry(key, entry);
  }

  /**
   * Atomic increment (canonical `CacheAdapter` signature: key, by, ttl) —
   * synchronous on purpose: no `await` between read and write means
   * concurrent bumps on the event loop can't interleave, which is the whole
   * point of the `CacheStore.increment` contract.
   *
   * TTL semantics follow the repo-core contract: `ttlSeconds` applies only
   * when the key is CREATED — an existing counter keeps its original expiry
   * (Redis `EXPIRE ... NX` semantics), so every conforming adapter ages a
   * counter identically.
   */
  increment(key: string, by = 1, ttlSeconds?: number): number {
    const now = this.now();
    const entry = this.cache.get(key);
    const live = entry && entry.expiresAt > now;
    const current = live && typeof entry.value === "number" ? entry.value : 0;
    const next = current + by;

    const effectiveTtlSeconds = ttlSeconds ?? this.defaultTtlSeconds;
    if (entry) this.currentBytes -= entry.size;
    this.cache.delete(key);
    const size = 8 + keyBytes(key); // a bare number — no need to JSON-stringify for sizing
    this.cache.set(key, {
      // `increment` is only meaningful on numeric keys; the store-wide
      // generic can't express "this one entry is a number".
      value: next as TValue,
      size,
      // TTL-on-create: keep the live entry's expiry; stamp fresh only when
      // the key is new or expired.
      expiresAt: live ? entry.expiresAt : now + Math.max(1, effectiveTtlSeconds) * 1000,
    });
    this.currentBytes += size;
    this.enforceLimits();
    return next;
  }

  async clear(pattern?: string): Promise<void> {
    if (pattern === undefined) {
      this.cache.clear();
      this.currentBytes = 0;
      return;
    }
    const regex = globToRegExp(pattern);
    for (const [key, entry] of this.cache) {
      if (regex.test(key)) this.removeEntry(key, entry);
    }
  }

  async close(): Promise<void> {
    clearInterval(this.cleanupTimer);
    this.cache.clear();
    this.currentBytes = 0;
  }

  stats(): CacheStats {
    return {
      entries: this.cache.size,
      memoryBytes: this.currentBytes,
      hits: this._hits,
      misses: this._misses,
      evictions: this._evictions,
    };
  }

  private removeEntry(key: string, entry: MemoryEntry<TValue>): void {
    this.cache.delete(key);
    this.currentBytes -= entry.size;
  }

  /** Every write path ends here, so no path can skip a limit. */
  private enforceLimits(): void {
    // The shared helper removes the entry; the callback keeps byte accounting in step.
    this._evictions += evictToSize(this.cache, this.maxEntries, (_key, entry) => {
      this.currentBytes -= entry.size;
    });
    // Over budget → evict down to the watermark, not merely back under the
    // budget; stopping at the budget made every following write evict again.
    if (this.maxMemoryBytes <= 0 || this.currentBytes <= this.maxMemoryBytes) return;
    const target = this.maxMemoryBytes * this.evictionWatermark;
    while (this.currentBytes > target) {
      const oldest = this.cache.entries().next();
      if (oldest.done) break;
      const [oldestKey, entry] = oldest.value;
      this.removeEntry(oldestKey, entry);
      this._evictions++;
    }
  }

  private cleanupExpired(): void {
    const now = this.now();
    for (const [key, entry] of this.cache.entries()) {
      if (entry.expiresAt <= now) {
        this.removeEntry(key, entry);
      }
    }
  }

  private estimateSize(value: TValue): number {
    try {
      const json = JSON.stringify(value);
      if (!json) return 0;
      return Buffer.byteLength(json, "utf8");
    } catch {
      return this.maxEntryBytes + 1;
    }
  }
}

/** A non-finite option is a configuration bug — `Math.max(min, NaN)` is NaN, which silently disabled the cap. */
function finite(name: string, value: number): number {
  if (!Number.isFinite(value)) {
    throw new Error(
      `[arc] MemoryCacheStore ${name} must be a finite number, got ${String(value)}.`,
    );
  }
  return value;
}

function clamp(name: string, value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, finite(name, value)));
}

function keyBytes(key: string): number {
  return Buffer.byteLength(key, "utf8");
}

/**
 * Translate a glob pattern (`prefix:*`, `*:tag:v`) into a regex. Only `*`
 * is honoured; other regex metachars are escaped so patterns can't inject
 * alternation/lookahead.
 */
function globToRegExp(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
  return new RegExp(`^${escaped}$`);
}
