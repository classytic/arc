/**
 * Event-handler placement: WHERE a module's event handler runs in a fleet (arc 2.59, the
 * 2026-12-12 CPU audit's decision 4).
 *
 * A transport delivers an event one of three ways:
 *   - `'broadcast'`: every subscribed process gets every event (`RedisEventTransport`, pub/sub).
 *     Needed for anything per process: SSE fan-out, in-memory cache invalidation.
 *   - `'competing'`: one consumer of a group gets each event (`RedisStreamTransport`, a consumer
 *     group; Kafka groups, BullMQ queues and SQS work the same way).
 *   - `'local'`: one process (`MemoryEventTransport`).
 *
 * A handler is one of two kinds:
 *   - `'once'`: a side effect (write a row, send a message, call an API). It must run once per
 *     event in the fleet. On a broadcast transport every process would run it, so arc subscribes
 *     it only in a process whose role runs side effects (`sideEffectRoles`, default `worker` and
 *     `all`) and skips it, by name in the boot log, elsewhere.
 *   - `'process'`: maintains this process's own state (a cache, a projection in memory). It runs
 *     in every process that receives the event, whatever its role.
 *
 * Delivery is at least once (an outbox relay retries, a stream redelivers), so a `'once'`
 * handler is still idempotent: key its write on the event id (`withInbox`, a unique index on
 * `meta.id`), never on "this runs once".
 *
 * The same split in other stacks: Kafka puts side-effect consumers in ONE consumer group (each
 * record to one member) and gives every node that needs a cache event its own group (broadcast);
 * BullMQ hands each job to one worker; NestJS CQRS event handlers run in-process in every node,
 * so side effects there go through a queue.
 */

import type { EventTransport } from "@classytic/primitives/events";

/** How a transport delivers one event to the processes subscribed to it. */
export type EventDelivery = "broadcast" | "competing" | "local" | "unknown";

/** Where a handler runs: once in the fleet (a side effect) or in every process (its own state). */
export type EventHandlerPlacement = "once" | "process";

/** A process role, as `createApp({ role })` names it. */
export type PlacementRole = "api" | "worker" | "relay" | "scheduler" | "all";

/** Roles that run `'once'` handlers on a broadcast transport unless the app says otherwise. */
export const DEFAULT_SIDE_EFFECT_ROLES: readonly PlacementRole[] = ["worker", "all"];

/** `createApp({ eventHandlerPlacement })`. */
export interface EventHandlerPlacementOptions {
  /**
   * What a handler WITHOUT `placement` does in a process that should not run side effects (an
   * `api` or `relay` process of a distributed deployment on a broadcast transport). It still
   * runs (today's behaviour); `'warn'` (default) names it at boot, `'error'` refuses to boot,
   * `'ignore'` says nothing.
   */
  readonly undeclared?: "warn" | "error" | "ignore";
  /** Roles that run `'once'` handlers on a broadcast transport. Default `['worker', 'all']`. */
  readonly sideEffectRoles?: readonly PlacementRole[];
}

/** Delivery a transport declares (`delivery`), else known by its name; `'unknown'` gates nothing. */
export function deliveryOf(
  transport: Pick<EventTransport, "name"> & { readonly delivery?: unknown },
): EventDelivery {
  const declared = transport.delivery;
  if (declared === "broadcast" || declared === "competing" || declared === "local") return declared;
  switch (transport.name) {
    case "memory":
      return "local";
    case "redis":
      return "broadcast";
    case "redis-stream":
      return "competing";
    default:
      return "unknown";
  }
}

/** The facts one boot decides placement from. */
export interface PlacementContext {
  readonly role: PlacementRole;
  readonly runtime: "memory" | "distributed";
  readonly delivery: EventDelivery;
  readonly options?: EventHandlerPlacementOptions | undefined;
}

/** The decision for one handler. */
export type PlacementDecision =
  | { readonly subscribe: true; readonly note?: "undeclared-here" | "process-on-competing" }
  | { readonly subscribe: false; readonly reason: "side-effect-elsewhere" };

/**
 * Decide one handler. Only a DISTRIBUTED runtime gates anything (one process runs every handler
 * exactly once anyway), and only a broadcast transport needs the role gate.
 */
export function decidePlacement(
  placement: EventHandlerPlacement | undefined,
  ctx: PlacementContext,
): PlacementDecision {
  if (ctx.runtime !== "distributed") return { subscribe: true };
  if (ctx.delivery === "competing") {
    return placement === "process"
      ? { subscribe: true, note: "process-on-competing" }
      : { subscribe: true };
  }
  if (ctx.delivery !== "broadcast") return { subscribe: true };
  const sideEffectsHere = (ctx.options?.sideEffectRoles ?? DEFAULT_SIDE_EFFECT_ROLES).includes(
    ctx.role,
  );
  if (placement === "once") {
    return sideEffectsHere
      ? { subscribe: true }
      : { subscribe: false, reason: "side-effect-elsewhere" };
  }
  if (placement === undefined && !sideEffectsHere)
    return { subscribe: true, note: "undeclared-here" };
  return { subscribe: true };
}
