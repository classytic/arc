import { scheduleBackground } from "../utils/runtime.js";

/**
 * Per-process single flight for cache fills: concurrent callers of the SAME key share one
 * computation. The key must encode the scope and the invalidation version, so sharing never
 * crosses callers or generations.
 */
export class CacheFlights {
  private readonly flights = new Map<string, Promise<unknown>>();

  /** Join the running fill (or refresh) of `key`, or start one. */
  run<T>(key: string, fill: () => Promise<T>): Promise<T> {
    const existing = this.flights.get(key);
    if (existing !== undefined) return existing as Promise<T>;
    return this.track(key, fill());
  }

  /**
   * Start a background fill of `key` unless one is running. Registered SYNCHRONOUSLY, so a
   * same-tick burst of stale readers starts one; a caller that misses meanwhile joins it.
   */
  refresh<T>(key: string, fill: () => Promise<T>): void {
    if (this.flights.has(key)) return;
    const flight = new Promise<T>((resolve, reject) => {
      scheduleBackground(() => {
        fill().then(resolve, reject);
      });
    });
    // The stale answer was already served; the next read tries again.
    this.track(key, flight).catch(() => {});
  }

  private track<T>(key: string, fill: Promise<T>): Promise<T> {
    const flight = fill.finally(() => {
      this.flights.delete(key);
    });
    this.flights.set(key, flight);
    return flight;
  }
}
