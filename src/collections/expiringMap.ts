import { assertCapacity } from "./boundedMap.js";

/** Milliseconds since the epoch. Stores that decide by time take one, so a test moves time itself. */
export type Clock = () => number;

/** Calls `Date.now` late: capturing the function would miss a clock faked after construction. */
export const systemClock: Clock = () => Date.now();

/** At most one full scan per this long, whatever the insert rate. */
const SWEEP_EVERY_MS = 1_000;

/**
 * A `Map` whose entries expire, bounded by `capacity`.
 *
 * - An expired entry is dropped when it is read. There is no timer: memory is bounded by
 *   `capacity`, so an idle process does no work.
 * - An insert into a full map drops expired entries, at most one scan a second, then the entry
 *   written longest ago. Scanning on every insert let a caller with ever-new keys (rotating
 *   addresses) charge the whole table to each request.
 * - `set` moves the key to the end; `get` does not. Values that must survive by use call `set`.
 */
export class ExpiringMap<K, V> {
  private readonly slots = new Map<K, { value: V; expiresAt: number }>();
  private readonly capacity: number;
  private readonly now: Clock;
  private nextSweepAt = Number.NEGATIVE_INFINITY;

  /** `Infinity` never evicts a live entry; the owner then calls {@link sweep}. */
  constructor(capacity: number, now: Clock = systemClock) {
    this.capacity = capacity === Infinity ? capacity : assertCapacity("capacity", capacity);
    this.now = now;
  }

  /** Entries held, counting expired ones not yet dropped. */
  get size(): number {
    return this.slots.size;
  }

  get(key: K): V | undefined {
    const slot = this.slots.get(key);
    if (slot === undefined) return undefined;
    if (slot.expiresAt > this.now()) return slot.value;
    this.slots.delete(key);
    return undefined;
  }

  set(key: K, value: V, ttlMs: number): void {
    const now = this.now();
    this.slots.delete(key);
    if (this.slots.size >= this.capacity) this.makeRoom(now);
    if (this.capacity > 0) this.slots.set(key, { value, expiresAt: now + ttlMs });
  }

  delete(key: K): boolean {
    return this.slots.delete(key);
  }

  /** Live entries, oldest write first. */
  *entries(): Generator<[K, V]> {
    const now = this.now();
    for (const [key, slot] of this.slots) if (slot.expiresAt > now) yield [key, slot.value];
  }

  clear(): void {
    this.slots.clear();
  }

  /** Drop every expired entry now. */
  sweep(): void {
    const now = this.now();
    for (const [key, slot] of this.slots) if (slot.expiresAt <= now) this.slots.delete(key);
  }

  private makeRoom(now: number): void {
    if (now >= this.nextSweepAt) {
      this.nextSweepAt = now + SWEEP_EVERY_MS;
      this.sweep();
    }
    for (const key of this.slots.keys()) {
      if (this.slots.size < this.capacity) break;
      this.slots.delete(key);
    }
  }
}
