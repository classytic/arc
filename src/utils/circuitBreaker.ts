/**
 * Circuit Breaker Pattern
 *
 * Wraps external service calls with failure protection.
 * Prevents cascading failures by "opening" the circuit when
 * a service is failing, allowing it time to recover.
 *
 * States:
 * - CLOSED: Normal operation, requests pass through
 * - OPEN: Too many failures, all requests fail fast
 * - HALF_OPEN: Testing if service recovered, limited requests
 *
 * @example
 * import { CircuitBreaker } from '@classytic/arc/utils';
 *
 * const paymentBreaker = new CircuitBreaker(async (amount) => {
 *   return await stripe.charges.create({ amount });
 * }, {
 *   failureThreshold: 5,
 *   resetTimeout: 30000,
 *   timeout: 5000,
 * });
 *
 * try {
 *   const result = await paymentBreaker.call(100);
 * } catch (error) {
 *   // Handle failure or circuit open
 * }
 */

import { type Clock, systemClock } from "../collections/expiringMap.js";
import { ArcError } from "./errors.js";

export const CircuitState = {
  CLOSED: "CLOSED",
  OPEN: "OPEN",
  HALF_OPEN: "HALF_OPEN",
} as const;

export type CircuitState = (typeof CircuitState)[keyof typeof CircuitState];

/**
 * Generic constraint for "any async function" that survives strict TS.
 *
 * `(...args: never[]) => Promise<unknown>` is the canonical modern pattern:
 * `never` in the contravariant args position lets concrete signatures
 * like `(amount: number) => Promise<Charge>` satisfy the constraint via
 * function-parameter bivariance, while `unknown` in the covariant return
 * position is the no-info-leak escape from `any`. `(...args: any[]) =>
 * Promise<any>` would silently disable type checking everywhere `T` flows.
 */
export type AnyAsyncFn = (...args: never[]) => Promise<unknown>;

/**
 * Cluster-wide failure counting for a circuit.
 *
 * ## What this shares, and what it deliberately does not
 *
 * It shares the failure SIGNAL, not the state machine. Each replica still owns
 * its own CLOSED/OPEN/HALF_OPEN transitions and its own probe scheduling; what
 * becomes cluster-wide is the count that decides when to trip.
 *
 * That is the whole of the problem worth solving. Per-replica counting means a
 * downstream outage costs `failureThreshold × replicas` real requests before
 * anything opens — at 5 and 50 that is 250 errors a failing payment gateway
 * absorbs while every pod independently rediscovers the same outage. Sharing
 * the count collapses it: the first replica trips at the threshold, and every
 * other replica trips on its NEXT failure, because the shared window is
 * already over the line.
 *
 * Sharing the full state machine instead would mean electing which replica
 * probes in HALF_OPEN — consensus, plus a lock, plus a read on the hot path.
 * The remaining gap without it is bounded and small: one extra failure per
 * replica, once, versus `failureThreshold` per replica every time.
 *
 * ## Cost
 *
 * ONLY the failure path calls this. A successful call never touches the
 * network, which matters because success is the common case and this wraps
 * things like a payment charge. `reset` is called when a circuit closes.
 *
 * ## Failure of the store itself
 *
 * Never propagates. If the shared counter is unreachable the breaker falls
 * back to its local count — degraded to the old behaviour, which is the
 * correct direction: a Redis blip must not disable the protection that exists
 * for a downstream outage, and the two often arrive together.
 */
export interface CircuitBreakerSharedState {
  /** Store name for diagnostics. */
  readonly name: string;
  /**
   * Record one failure for `circuit` and return the CLUSTER-wide count within
   * the current window. Implementations expire the window so a long-ago
   * outage does not trip a healthy circuit.
   */
  recordFailure(circuit: string): Promise<number>;
  /** Clear the window — called when this replica closes the circuit. */
  reset(circuit: string): Promise<void>;
}

export interface CircuitBreakerOptions {
  /** The time, in ms. A test passes its own. */
  now?: Clock;

  /**
   * Number of failures before opening circuit
   * @default 5
   */
  failureThreshold?: number;

  /**
   * Time in ms before attempting to close circuit
   * @default 60000 (60 seconds)
   */
  resetTimeout?: number;

  /**
   * Request timeout in ms
   * @default 10000 (10 seconds)
   */
  timeout?: number;

  /**
   * Number of successful requests in HALF_OPEN before closing
   * @default 1
   */
  successThreshold?: number;

  /**
   * Maximum concurrent probe calls allowed while HALF_OPEN.
   * After `resetTimeout`, only this many callers actually test the
   * downstream — the rest fail fast (or hit the fallback) as if the
   * circuit were still open. Without a cap, every queued caller floods
   * a barely-recovered dependency the instant the circuit half-opens.
   * @default 1
   */
  halfOpenMaxProbes?: number;

  /**
   * Abort the underlying operation when the breaker times out.
   * When `true`, the wrapped function receives an `AbortSignal` as an
   * EXTRA TRAILING argument, aborted on timeout — pass it to fetch/DB
   * calls so timed-out work stops consuming sockets and pool slots
   * instead of running to completion behind the rejected caller.
   * Opt-in because it changes the wrapped function's call shape.
   * @default false
   *
   * @example
   * const breaker = new CircuitBreaker(
   *   async (url: string, signal?: AbortSignal) => fetch(url, { signal }),
   *   { timeout: 5000, propagateAbort: true },
   * );
   */
  propagateAbort?: boolean;

  /**
   * Fallback function when circuit is open.
   * Receives the same arguments as the wrapped function.
   */
  fallback?: (...args: unknown[]) => Promise<unknown>;

  /**
   * Callback when state changes
   */
  onStateChange?: (from: CircuitState, to: CircuitState) => void;

  /**
   * Callback on error
   */
  onError?: (error: Error) => void;

  /**
   * Name for logging/monitoring
   */
  name?: string;

  /**
   * Cluster-wide failure counting — see {@link CircuitBreakerSharedState}.
   *
   * Omit for a single process, where the local count already IS the cluster
   * count. Under a multi-replica deployment this is what stops every replica
   * absorbing the full threshold before anything trips.
   *
   * Requires a stable {@link CircuitBreakerOptions.name}: it is the key every
   * replica must agree on. A breaker with `sharedState` and no `name` throws
   * at construction rather than silently counting under a generated id that no
   * other replica shares.
   */
  sharedState?: CircuitBreakerSharedState;
}

export interface CircuitBreakerStats {
  name?: string;
  state: CircuitState;
  failures: number;
  successes: number;
  totalCalls: number;
  openedAt: number | null;
  lastCallAt: number | null;
}

/**
 * Thrown when a call is refused because the circuit is OPEN (or HALF_OPEN with
 * every probe slot taken).
 *
 * An `ArcError` with status **503**, code `arc.circuit_open`. It extended plain
 * `Error` and carried no status, so an open circuit reaching arc's error
 * handler was classified `arc.internal_error`: a 500, logged at error level
 * with a stack trace, once per fast-failed call. That is the opposite of what
 * a breaker is for — it turned deliberate, cheap load shedding into the
 * loudest failure in the logs, during exactly the outage where it fires
 * thousands of times a minute.
 *
 * `retryAfter` (seconds, rounded up) is when the circuit next probes; the
 * error handler sends it as `Retry-After`, so well-behaved clients back off
 * for as long as the breaker is actually going to refuse them.
 */
export class CircuitBreakerError extends ArcError {
  readonly state: CircuitState;
  /** Seconds until the circuit next probes, when known. */
  readonly retryAfter?: number;

  constructor(message: string, state: CircuitState, retryAfter?: number) {
    super(message, {
      code: "arc.circuit_open",
      statusCode: 503,
      details: { state, ...(retryAfter !== undefined ? { retryAfter } : {}) },
    });
    this.name = "CircuitBreakerError";
    this.state = state;
    if (retryAfter !== undefined) this.retryAfter = retryAfter;
  }
}

/** Whole seconds until `until` (epoch ms), never below 1 — `Retry-After: 0` invites a stampede. */
function secondsUntil(until: number, now: number): number {
  return Math.max(1, Math.ceil((until - now) / 1000));
}

export class CircuitBreaker<T extends AnyAsyncFn> {
  private readonly now: Clock;
  private state: CircuitState = CircuitState.CLOSED;
  private failures: number = 0;
  private successes: number = 0;
  private totalCalls: number = 0;
  private nextAttempt: number = 0;
  private lastCallAt: number | null = null;
  private openedAt: number | null = null;

  private halfOpenInFlight: number = 0;

  private readonly failureThreshold: number;
  private readonly resetTimeout: number;
  private readonly timeout: number;
  private readonly successThreshold: number;
  private readonly halfOpenMaxProbes: number;
  private readonly propagateAbort: boolean;
  private readonly fallback?: (...args: unknown[]) => Promise<unknown>;
  private readonly onStateChange?: (from: CircuitState, to: CircuitState) => void;
  private readonly onError?: (error: Error) => void;
  private readonly name: string;
  private readonly sharedState?: CircuitBreakerSharedState;

  private readonly fn: T;

  constructor(fn: T, options: CircuitBreakerOptions = {}) {
    this.fn = fn;
    this.now = options.now ?? systemClock;
    // A shared counter is keyed by the circuit name, so every replica has to
    // agree on it. The default name is per-instance, which would give each
    // replica its own key — the exact per-replica counting this exists to end,
    // with the added cost of a Redis round trip. Refuse instead.
    if (options.sharedState && !options.name) {
      throw new Error(
        "[arc] CircuitBreaker: `sharedState` requires an explicit `name` — it is the key every replica counts under. Without it each replica would count under its own key.",
      );
    }
    this.sharedState = options.sharedState;
    this.failureThreshold = options.failureThreshold ?? 5;
    this.resetTimeout = options.resetTimeout ?? 60000;
    this.timeout = options.timeout ?? 10000;
    this.successThreshold = options.successThreshold ?? 1;
    this.halfOpenMaxProbes = options.halfOpenMaxProbes ?? 1;
    this.propagateAbort = options.propagateAbort ?? false;
    this.fallback = options.fallback;
    this.onStateChange = options.onStateChange;
    this.onError = options.onError;
    this.name = options.name ?? "CircuitBreaker";
  }

  /**
   * Call the wrapped function with circuit breaker protection
   */
  async call(...args: Parameters<T>): Promise<ReturnType<T>> {
    this.totalCalls++;
    this.lastCallAt = this.now();

    // Check circuit state
    if (this.state === CircuitState.OPEN) {
      if (this.now() < this.nextAttempt) {
        // Circuit still open, fail fast
        const error = new CircuitBreakerError(
          `Circuit breaker is OPEN for ${this.name}`,
          CircuitState.OPEN,
          secondsUntil(this.nextAttempt, this.now()),
        );

        // Use fallback if available
        if (this.fallback) {
          return this.fallback(...args) as ReturnType<T>;
        }

        throw error;
      }

      // Try transitioning to HALF_OPEN
      this.setState(CircuitState.HALF_OPEN);
    }

    // Probe fencing: while HALF_OPEN, only `halfOpenMaxProbes` callers may
    // actually test the downstream. Every concurrent caller that arrived
    // while the circuit was open observes the same eligible-to-probe state
    // after resetTimeout — without this gate they would ALL rush the
    // barely-recovered dependency at once.
    let isProbe = false;
    if (this.state === CircuitState.HALF_OPEN) {
      if (this.halfOpenInFlight >= this.halfOpenMaxProbes) {
        if (this.fallback) {
          return this.fallback(...args) as ReturnType<T>;
        }
        // The probe in flight decides within one call's `timeout`; that is the
        // honest upper bound on how long this caller should wait.
        throw new CircuitBreakerError(
          `Circuit breaker is HALF_OPEN for ${this.name} — probe slots full`,
          CircuitState.HALF_OPEN,
          Math.max(1, Math.ceil(this.timeout / 1000)),
        );
      }
      this.halfOpenInFlight++;
      isProbe = true;
    }

    try {
      // Execute with timeout
      const result = await this.executeWithTimeout(args);

      // Success
      this.onSuccess();
      return result;
    } catch (err) {
      // Failure
      this.onFailure(err instanceof Error ? err : new Error(String(err)));
      throw err;
    } finally {
      if (isProbe) {
        this.halfOpenInFlight--;
      }
    }
  }

  /**
   * Execute function with timeout. With `propagateAbort`, the wrapped fn
   * receives a trailing AbortSignal that fires on timeout — the breaker's
   * timeout otherwise only rejects the CALLER while the underlying work
   * keeps consuming sockets/pool slots to completion.
   */
  private async executeWithTimeout(args: Parameters<T>): Promise<ReturnType<T>> {
    const controller = this.propagateAbort ? new AbortController() : undefined;

    return new Promise<ReturnType<T>>((resolve, reject) => {
      const timeoutId = setTimeout(() => {
        controller?.abort(new Error(`Request timeout after ${this.timeout}ms`));
        reject(new Error(`Request timeout after ${this.timeout}ms`));
      }, this.timeout);

      // The trailing-signal call shape is opt-in (`propagateAbort`) and
      // outside `T`'s declared parameters — cast at this single call site.
      const invocation = controller
        ? (this.fn as unknown as (...a: unknown[]) => Promise<unknown>)(...args, controller.signal)
        : this.fn(...args);

      invocation
        .then((result) => {
          clearTimeout(timeoutId);
          // `T extends AnyAsyncFn` widens the return slot to `Promise<unknown>`
          // for variance reasons; the value at runtime is whatever the caller's
          // concrete signature returns. Cast at the resolve boundary only.
          resolve(result as Awaited<ReturnType<T>>);
        })
        .catch((error) => {
          clearTimeout(timeoutId);
          reject(error);
        });
    });
  }

  /**
   * Handle successful call
   */
  private onSuccess(): void {
    this.failures = 0;
    this.successes++;

    if (this.state === CircuitState.HALF_OPEN) {
      // Check if we should close the circuit
      if (this.successes >= this.successThreshold) {
        this.setState(CircuitState.CLOSED);
        this.successes = 0;
        // Clear the cluster window only on a real recovery — `successThreshold`
        // probes passed, not one lucky call. Clearing on every success would
        // let a downstream that alternates pass/fail keep resetting the window
        // and never trip anywhere.
        this.clearSharedWindow();
      }
    }
  }

  /**
   * Handle failed call
   */
  private onFailure(error: Error): void {
    this.failures++;
    this.successes = 0;

    if (this.onError) {
      this.onError(error);
    }

    const trippedLocally =
      this.state === CircuitState.HALF_OPEN || this.failures >= this.failureThreshold;
    if (trippedLocally) {
      this.trip();
    }

    if (!this.sharedState) return;

    // Published on EVERY failure — a replica that already tripped still has to
    // let the others see it, and one that has not still has to contribute.
    //
    // Deliberately NOT awaited. The caller's error is already on its way back;
    // making it wait for a round trip would add latency to the failure path,
    // and would hang it outright when the unreachable thing is the counter
    // store. Tripping a tick later costs nothing.
    void this.sharedState
      .recordFailure(this.name)
      .then((clusterFailures) => {
        if (
          !trippedLocally &&
          this.state === CircuitState.CLOSED &&
          clusterFailures >= this.failureThreshold
        ) {
          this.trip();
        }
      })
      .catch(() => {
        // Degrade to local counting, silently. A breaker that stops protecting
        // because its bookkeeping store blinked is worse than one that counts
        // per replica — and those two outages tend to arrive together.
      });
  }

  /** Open the circuit and schedule the next probe. */
  private trip(): void {
    this.setState(CircuitState.OPEN);
    this.nextAttempt = this.now() + this.resetTimeout;
    this.openedAt = this.now();
  }

  /** Best-effort clear of the cluster failure window. Never throws. */
  private clearSharedWindow(): void {
    if (!this.sharedState) return;
    void this.sharedState.reset(this.name).catch(() => {
      // Same reasoning as `recordFailure` — the window's own TTL is the
      // backstop, so a failed reset expires rather than sticking.
    });
  }

  /**
   * Change circuit state
   */
  private setState(newState: CircuitState): void {
    const oldState = this.state;
    if (oldState !== newState) {
      this.state = newState;

      if (this.onStateChange) {
        this.onStateChange(oldState, newState);
      }
    }
  }

  /**
   * Manually open the circuit
   */
  open(): void {
    this.setState(CircuitState.OPEN);
    this.nextAttempt = this.now() + this.resetTimeout;
    this.openedAt = this.now();
  }

  /**
   * Manually close the circuit
   */
  close(): void {
    this.failures = 0;
    this.successes = 0;
    this.setState(CircuitState.CLOSED);
    this.openedAt = null;
  }

  /**
   * Get current statistics
   */
  getStats(): CircuitBreakerStats {
    return {
      name: this.name,
      state: this.state,
      failures: this.failures,
      successes: this.successes,
      totalCalls: this.totalCalls,
      openedAt: this.openedAt,
      lastCallAt: this.lastCallAt,
    };
  }

  /**
   * Get current state
   */
  getState(): CircuitState {
    return this.state;
  }

  /**
   * Check if circuit is open
   */
  isOpen(): boolean {
    return this.state === CircuitState.OPEN;
  }

  /**
   * Check if circuit is closed
   */
  isClosed(): boolean {
    return this.state === CircuitState.CLOSED;
  }

  /**
   * Reset statistics
   */
  reset(): void {
    this.failures = 0;
    this.successes = 0;
    this.totalCalls = 0;
    this.lastCallAt = null;
    this.openedAt = null;
    this.setState(CircuitState.CLOSED);
  }
}

/**
 * Create a circuit breaker with sensible defaults
 *
 * @example
 * const emailBreaker = createCircuitBreaker(
 *   async (to, subject, body) => sendEmail(to, subject, body),
 *   { name: 'email-service' }
 * );
 */
export function createCircuitBreaker<T extends AnyAsyncFn>(
  fn: T,
  options?: CircuitBreakerOptions,
): CircuitBreaker<T> {
  return new CircuitBreaker(fn, options);
}

/**
 * Circuit breaker registry for managing multiple breakers
 */
export class CircuitBreakerRegistry {
  private breakers: Map<string, CircuitBreaker<AnyAsyncFn>> = new Map();

  /**
   * Register a circuit breaker
   */
  register<T extends AnyAsyncFn>(
    name: string,
    fn: T,
    options?: Omit<CircuitBreakerOptions, "name">,
  ): CircuitBreaker<T> {
    const breaker = new CircuitBreaker(fn, { ...options, name });
    this.breakers.set(name, breaker as CircuitBreaker<AnyAsyncFn>);
    return breaker;
  }

  /**
   * Get a circuit breaker by name
   */
  get(name: string): CircuitBreaker<AnyAsyncFn> | undefined {
    return this.breakers.get(name);
  }

  /**
   * Get all breakers
   */
  getAll(): Map<string, CircuitBreaker<AnyAsyncFn>> {
    return this.breakers;
  }

  /**
   * Get statistics for all breakers
   */
  getAllStats(): Record<string, CircuitBreakerStats> {
    const stats: Record<string, CircuitBreakerStats> = {};
    for (const [name, breaker] of this.breakers.entries()) {
      stats[name] = breaker.getStats();
    }
    return stats;
  }

  /**
   * Reset all breakers
   */
  resetAll(): void {
    for (const breaker of this.breakers.values()) {
      breaker.reset();
    }
  }

  /**
   * Open all breakers
   */
  openAll(): void {
    for (const breaker of this.breakers.values()) {
      breaker.open();
    }
  }

  /**
   * Close all breakers
   */
  closeAll(): void {
    for (const breaker of this.breakers.values()) {
      breaker.close();
    }
  }
}

/**
 * Create a new CircuitBreakerRegistry instance.
 * Use this instead of a global singleton — attach to fastify.arc or pass explicitly.
 */
export function createCircuitBreakerRegistry(): CircuitBreakerRegistry {
  return new CircuitBreakerRegistry();
}
