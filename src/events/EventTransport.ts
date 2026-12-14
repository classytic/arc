/**
 * Internal arc events module — concrete in-memory transport.
 *
 * **Public type contracts moved out (arc 2.12).** `EventMeta`, `DomainEvent`,
 * `EventHandler`, `EventLogger`, `EventTransport`, `DeadLetteredEvent`,
 * `PublishManyResult`, plus the `createEvent` / `createChildEvent` /
 * `matchEventPattern` helpers, are now owned by `@classytic/primitives/events`.
 * Two reasons:
 *
 *   1. The shapes ARE the cross-package contract. arc, arc-next, mongokit's
 *      audit-log plugin, future kits and downstream services all share them.
 *      Owning them in `primitives` (pure types, zero runtime, zero deps)
 *      eliminates the "manually mirror in two places" problem the previous
 *      `primitives/src/events.ts` header explicitly called out.
 *   2. Inverting the dependency direction lets future packages (sqlitekit
 *      audit, billing services) consume the contract without depending on
 *      arc's HTTP-coupled stack.
 *
 * Hosts MUST import the types from primitives directly:
 *
 * ```typescript
 * import type {
 *   EventMeta, DomainEvent, EventHandler, EventTransport,
 *   DeadLetteredEvent, PublishManyResult,
 * } from '@classytic/primitives/events';
 * import { createEvent, createChildEvent } from '@classytic/primitives/events';
 * ```
 *
 * arc's `events/index.ts` barrel does NOT re-export these — by design, so
 * that consumer code is forced into the canonical import path and the org's
 * "no re-exports" rule holds at every public surface.
 *
 * What stays here:
 *   - `MemoryEventTransport` — the in-memory `EventTransport` implementation
 *     used as arc's default transport. Its handler-set state is process-local;
 *     wrong layer for primitives.
 *   - `MemoryEventTransportOptions` — its options shape.
 *
 * Inside arc, files that previously imported types from `./EventTransport.js`
 * keep working: this file re-exports them from primitives for arc's own
 * call sites. That re-export is an internal refactor convenience — the
 * public `events/index.ts` barrel stays clean.
 */

import {
  createEventRouter,
  type DomainEvent,
  type EventHandler,
  type EventLogger,
  type EventTransport,
  type PublishManyResult,
} from "@classytic/primitives/events";
import { runWorkScope, workSeedFromEvent } from "../context/workScope.js";

// Internal re-exports for arc's own modules. NOT surfaced through the public
// `events/index.ts` barrel — callers outside arc must import from
// `@classytic/primitives/events` directly. See the file-header rationale.
// `EventMeta` is NOT in this list: no arc module referenced it, and the block
// exists only to serve arc's own imports. Hosts take it from
// `@classytic/primitives/events`, as the header says.
export type {
  DeadLetteredEvent,
  DomainEvent,
  EventHandler,
  EventLogger,
  EventTransport,
  PublishManyResult,
} from "@classytic/primitives/events";
export { createChildEvent, createEvent } from "@classytic/primitives/events";

/**
 * Decorator key holding the RAW `EventTransport` an app registered.
 *
 * `fastify.events` is a request-facing FACADE — different signature
 * (`publish(type, payload, meta?)`) and fail-open by design — so machinery
 * that must observe publish failure (the outbox relay) resolves the transport
 * through this key instead. `Symbol.for` so it still matches across two arc
 * copies in one dependency graph; deliberately NOT on the public
 * `EventsDecorator` surface.
 */
export const ARC_EVENT_TRANSPORT = Symbol.for("arc.eventTransport");

/**
 * Read the raw transport an app registered, or `undefined` when the events
 * plugin was never registered (or predates this key).
 *
 * Callers decide what absence means: the outbox treats it as "no transport",
 * which is a boot-time error rather than a silent no-op relay.
 */
export function resolveEventTransport(fastify: unknown): EventTransport | undefined {
  if (typeof fastify !== "object" || fastify === null) return undefined;
  const found = Reflect.get(fastify, ARC_EVENT_TRANSPORT);
  return typeof found === "object" && found !== null ? (found as EventTransport) : undefined;
}

export interface MemoryEventTransportOptions {
  /** Logger for error/warning messages (default: console) */
  logger?: EventLogger;
  /**
   * What a THROWING subscriber does to `publish()`.
   *
   * - `'log'` (default) — logged, `publish()` still resolves. The
   *   fire-and-forget bus contract: one broken analytics subscriber must not
   *   fail a publisher's request.
   * - `'throw'` — REJECTS with an `AggregateError` after running every
   *   handler. Required for at-least-once PROCESSING: with this transport
   *   `publish()` IS the handling, so a swallowed error reads to an outbox
   *   relay as delivery and the row is acknowledged, never retried.
   *
   * Retry redelivers to ALL matching handlers (no per-handler cursor), so
   * handlers must be idempotent. Every handler runs before the rejection.
   */
  onHandlerError?: "log" | "throw";
  /**
   * Whether independent subscribers run one at a time or together.
   *
   * - `'sequential'` (default) — handler N+1 starts after handler N settles.
   * - `'parallel'` — all matching handlers start together; `publish()` resolves
   *   when the last settles.
   *
   * Same delivery and the same failure semantics either way: every handler
   * still receives the event, every failure is still collected, and `'throw'`
   * still rejects with one `AggregateError` after all of them have run.
   *
   * **Opting in requires an AUDIT, not an assumption.** Every other transport
   * in this package runs matching handlers sequentially in registration order
   * (`redis-stream.ts` states it outright; `redis.ts` implements it), so an app
   * relying on that order is relying on documented behaviour — switching this
   * on is what breaks it, and swapping to a broker would not have surfaced it.
   * Confirm no subscriber reads another subscriber's write before enabling.
   *
   * Measured on one order placement: 6 subscribers, each spending most of its
   * time on its own round trips, cost 2.8s sequentially — the length of the
   * QUEUE, not of the work.
   */
  handlerDispatch?: "sequential" | "parallel";
  /**
   * Called when a published event matched ZERO subscribers.
   *
   * Silence is the default because a fire-and-forget bus legitimately carries
   * events nobody wants. It stops being legitimate the moment an OUTBOX is
   * wired: the relay acknowledges a row it delivered to nobody, so the numbers
   * report success and the instruction the event carried was never carried
   * out. A host that expects its events to be consumed passes this and finds
   * out.
   *
   * Runs inside the publish's work scope, after handler resolution and before
   * the (empty) dispatch. It must not throw — a reporter that fails must not
   * decide whether an event was published.
   *
   * MEMORY TRANSPORT ONLY, and deliberately so — this is not an oversight to be
   * fixed by adding it to the Redis transports. In-process, "no handler
   * matched" IS "nobody consumed it": this process is the whole bus. On a
   * broker, no LOCAL handler matched says nothing about consumption — another
   * replica, another consumer group, or a consumer not yet started may own the
   * event, and firing there would report a healthy fan-out as a fault every
   * time work is routed away from this node. The broker's own pending/lag
   * metrics answer that question; this one cannot.
   */
  onUnroutedEvent?: (event: DomainEvent) => void;
  /**
   * Cap on handlers running at once under `'parallel'`. Default: unlimited.
   *
   * Sequential dispatch was an accidental per-publish rate limiter on whatever
   * pool the handlers share; removing it converts a latency problem into a
   * saturation one when several publishes overlap. `RedisStreamTransport`
   * exposes `processingConcurrency` for the same reason — this is its peer, so
   * an operator has a dial rather than only "queued" or "all at once".
   *
   * Ignored under `'sequential'`, which is already a concurrency of 1.
   */
  handlerConcurrency?: number;
}

/**
 * In-memory event transport (default).
 *
 * Events are delivered synchronously within the process. Not suitable for
 * multi-instance deployments — pair with `RedisEventTransport` /
 * `RedisStreamTransport` (subpath imports) for those.
 */
export class MemoryEventTransport implements EventTransport {
  readonly name = "memory";
  /** This process only (`events/placement.ts`). */
  readonly delivery = "local" as const;
  private router = createEventRouter<EventHandler>();
  private logger: EventLogger;
  private onHandlerError: "log" | "throw";
  private handlerDispatch: "sequential" | "parallel";
  private handlerConcurrency: number;
  private onUnroutedEvent: ((event: DomainEvent) => void) | undefined;

  constructor(options?: MemoryEventTransportOptions) {
    this.logger = options?.logger ?? console;
    this.onHandlerError = options?.onHandlerError ?? "log";
    this.handlerDispatch = options?.handlerDispatch ?? "sequential";
    this.onUnroutedEvent = options?.onUnroutedEvent;
    const cap = options?.handlerConcurrency;
    // A non-integer or <1 cap would stall the pool loop below rather than
    // widen it — refuse at construction instead of hanging at publish.
    if (cap !== undefined && (!Number.isInteger(cap) || cap < 1)) {
      throw new TypeError(
        `MemoryEventTransport: handlerConcurrency must be a positive integer, received ${String(cap)}`,
      );
    }
    this.handlerConcurrency = cap ?? Number.POSITIVE_INFINITY;
  }

  /**
   * One work scope per publish, around the WHOLE handler set — so every
   * handler of this event, parallel or not, shares one `requestScopedCache()`
   * and one correlation id. Inherits an active request scope (a live
   * in-request dispatch keeps the request's reads); a relay- or job-driven
   * publish gets its own.
   */
  publish(event: DomainEvent): Promise<void> {
    return runWorkScope(workSeedFromEvent(event), () => this.dispatch(event));
  }

  private async dispatch(event: DomainEvent): Promise<void> {
    // The primitives router: `matchEventPattern` semantics, amortized O(1) per publish.
    const allHandlers = this.router.route(event.type);

    if (allHandlers.length === 0 && this.onUnroutedEvent) {
      try {
        this.onUnroutedEvent(event);
      } catch (err) {
        // A reporter that cannot report must not change delivery.
        try {
          this.logger.error(`[EventTransport] onUnroutedEvent threw for ${event.type}:`, err);
        } catch {
          /* nothing left to do */
        }
      }
    }

    // Execute handlers (catch errors so one handler doesn't block others).
    // Errors are always collected, never allowed to abort the loop — under
    // `onHandlerError: 'throw'` they surface AFTER every subscriber has had
    // the event, because a failure must not deprive the others of it.
    const failures: unknown[] = [];
    const run = async (handler: EventHandler): Promise<void> => {
      try {
        await handler(event);
      } catch (err) {
        // Record BEFORE logging. A logger is caller-supplied and the default is
        // raw `console` — an EPIPE on a closed stdout or a throwing test spy
        // would otherwise lose the failure it was called to report.
        failures.push(err);
        try {
          this.logger.error(`[EventTransport] Handler error for ${event.type}:`, err);
        } catch {
          // A logger that cannot log must not decide whether subscribers ran.
        }
      }
    };

    if (this.handlerDispatch === "parallel") {
      /**
       * `allSettled`, not `all`. Correctness must not rest on `run` never
       * rejecting: `all` short-circuits on the first rejection and resolves
       * `publish()` while the other handlers are still in flight — detached
       * work racing the outbox relay's redelivery of the same event. `run` is
       * written not to reject, and `allSettled` means the next person to add a
       * timeout or a metric to it cannot silently break that.
       */
      const pending = allHandlers;
      if (this.handlerConcurrency >= pending.length) {
        await Promise.allSettled(pending.map(run));
      } else {
        // Fixed-size worker pool — each worker pulls the next handler as it
        // frees up, so at most `handlerConcurrency` are ever in flight.
        let next = 0;
        const worker = async (): Promise<void> => {
          while (next < pending.length) {
            const handler = pending[next++];
            if (handler) await run(handler);
          }
        };
        await Promise.allSettled(Array.from({ length: this.handlerConcurrency }, worker));
      }
    } else {
      for (const handler of allHandlers) await run(handler);
    }

    /**
     * Rejecting is what lets an OUTBOX see the failure. With this transport,
     * `publish()` IS the handling — synchronous and in-process — so resolving
     * after a handler threw tells the relay the event was delivered, and the
     * row is acknowledged and never retried. Measured: handler throws once,
     * `relayBatch()` reports `relayed: 1, publishFailed: 0`, and the next tick
     * finds nothing. A broker-backed transport has no such ambiguity — publish
     * means "durably handed off" and redelivery is the consumer group's job.
     */
    if (failures.length > 0 && this.onHandlerError === "throw") {
      throw new AggregateError(
        failures,
        `[EventTransport] ${failures.length} handler(s) failed for ${event.type}: ${describeFailures(failures)}`,
      );
    }
  }

  /**
   * Reference `publishMany` implementation — delegates to `publish()` in order.
   *
   * Production transports (Kafka, Redis pipeline, SQS batch) should override
   * this with a single batched network call. Memory transport has nothing to
   * batch, so we just loop — the loop still returns a proper result map so
   * `EventOutbox.relay` can exercise the batched code path in tests.
   */
  async publishMany(events: readonly DomainEvent[]): Promise<PublishManyResult> {
    const results = new Map<string, Error | null>();
    for (const event of events) {
      try {
        await this.publish(event);
        results.set(event.meta.id, null);
      } catch (err) {
        results.set(event.meta.id, err instanceof Error ? err : new Error(String(err)));
      }
    }
    return results;
  }

  async subscribe(pattern: string, handler: EventHandler): Promise<() => void> {
    this.router.add(pattern, handler);
    return () => {
      this.router.remove(pattern, handler);
    };
  }

  async close(): Promise<void> {
    this.router.clear();
  }
}

/** Per-cause and total caps, so a dead-lettered row's `lastError` stays readable and bounded. */
const CAUSE_MESSAGE_MAX = 300;
const FAILURES_MESSAGE_MAX = 1500;

/** Every cause's message, `; `-joined and truncated — the aggregate names what failed. */
function describeFailures(failures: readonly unknown[]): string {
  const parts = failures.map((err) => {
    const message = err instanceof Error ? err.message : String(err);
    return message.length > CAUSE_MESSAGE_MAX ? `${message.slice(0, CAUSE_MESSAGE_MAX)}…` : message;
  });
  const joined = parts.join("; ");
  return joined.length > FAILURES_MESSAGE_MAX
    ? `${joined.slice(0, FAILURES_MESSAGE_MAX)}… (${failures.length} causes)`
    : joined;
}
