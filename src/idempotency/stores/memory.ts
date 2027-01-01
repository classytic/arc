/**
 * In-Memory Idempotency Store
 *
 * Default store for development and small deployments.
 * NOT suitable for multi-instance deployments - use Redis or similar.
 *
 * Features:
 * - Automatic TTL expiration
 * - Lock support for concurrent request handling
 * - Periodic cleanup of expired entries
 * - Prefix-based operations for raw key invalidation
 */

import { type Clock, ExpiringMap, systemClock } from "../../collections/expiringMap.js";
import type {
  IdempotencyAcquisition,
  IdempotencyLock,
  IdempotencyResult,
  IdempotencyStore,
} from "./interface.js";

export interface MemoryIdempotencyStoreOptions {
  /** Default TTL in milliseconds (default: 86400000 = 24h) */
  ttlMs?: number;
  /** Cleanup interval in milliseconds (default: 60000 = 1 min) */
  cleanupIntervalMs?: number;
  /** Maximum entries before oldest are evicted (default: 10000) */
  maxEntries?: number;
  /** The time, in ms. A test passes its own. */
  now?: Clock;
}

export class MemoryIdempotencyStore implements IdempotencyStore {
  readonly name = "memory";
  readonly completionReleasesLock = true;
  private readonly results: ExpiringMap<string, IdempotencyResult>;
  /** Never evicted while live: dropping a lock would let the same request run twice. */
  private readonly locks: ExpiringMap<string, IdempotencyLock>;
  private readonly now: Clock;
  private readonly cleanupInterval: ReturnType<typeof setInterval>;

  constructor(options: MemoryIdempotencyStoreOptions = {}) {
    this.now = options.now ?? systemClock;
    this.results = new ExpiringMap(options.maxEntries ?? 10_000, this.now);
    this.locks = new ExpiringMap(Infinity, this.now);
    this.cleanupInterval = setInterval(() => {
      this.results.sweep();
      this.locks.sweep();
    }, options.cleanupIntervalMs ?? 60_000);
    // Don't keep the process alive just for cleanup
    this.cleanupInterval.unref?.();
  }

  async get(key: string): Promise<IdempotencyResult | undefined> {
    return this.results.get(key);
  }

  async set(key: string, result: Omit<IdempotencyResult, "key">): Promise<void> {
    this.writeResult(key, result);
  }

  private writeResult(key: string, result: Omit<IdempotencyResult, "key">): void {
    const ttlMs = new Date(result.expiresAt).getTime() - this.now();
    this.results.set(key, { ...result, key }, ttlMs);
  }

  async setIfLocked(
    key: string,
    requestId: string,
    result: Omit<IdempotencyResult, "key">,
  ): Promise<boolean> {
    if (this.locks.get(key)?.requestId !== requestId) return false;
    // No await or overridable method between the ownership check and write.
    this.writeResult(key, result);
    this.locks.delete(key);
    return true;
  }

  async acquire(
    key: string,
    requestId: string,
    lockTtlMs: number,
  ): Promise<IdempotencyAcquisition> {
    // Synchronous from here on: no other caller can interleave between the checks and the lock.
    const result = this.results.get(key);
    if (result) return { status: "completed", result };
    return { status: this.lock(key, requestId, lockTtlMs) ? "acquired" : "locked" };
  }

  async tryLock(key: string, requestId: string, ttlMs: number): Promise<boolean> {
    return this.lock(key, requestId, ttlMs);
  }

  private lock(key: string, requestId: string, ttlMs: number): boolean {
    if (this.locks.get(key)) return false;
    const now = this.now();
    const lockedAt = new Date(now);
    this.locks.set(key, { key, requestId, lockedAt, expiresAt: new Date(now + ttlMs) }, ttlMs);
    return true;
  }

  async unlock(key: string, requestId: string): Promise<void> {
    if (this.locks.get(key)?.requestId === requestId) this.locks.delete(key);
  }

  async isLocked(key: string): Promise<boolean> {
    return this.locks.get(key) !== undefined;
  }

  async delete(key: string): Promise<void> {
    this.results.delete(key);
    this.locks.delete(key);
  }

  async deleteByPrefix(prefix: string): Promise<number> {
    let count = 0;
    for (const [key] of this.results.entries()) {
      if (key.startsWith(prefix) && this.results.delete(key)) count++;
    }
    for (const [key] of this.locks.entries()) if (key.startsWith(prefix)) this.locks.delete(key);
    return count;
  }

  async findByPrefix(prefix: string): Promise<IdempotencyResult | undefined> {
    for (const [key, result] of this.results.entries()) if (key.startsWith(prefix)) return result;
    return undefined;
  }

  async close(): Promise<void> {
    clearInterval(this.cleanupInterval);
    this.results.clear();
    this.locks.clear();
  }

  /** Get current stats (for debugging/monitoring) */
  getStats(): { results: number; locks: number } {
    return { results: this.results.size, locks: this.locks.size };
  }
}
