/**
 * Module event-handler lifecycle — subscription in dependency order with
 * rollback-on-failure, and best-effort reverse-order teardown.
 */

import type { FastifyInstance } from "fastify";
import type { EventHandler } from "../../events/EventTransport.js";
import { decidePlacement, type PlacementContext } from "../../events/placement.js";
import { wrapWithAttribution, wrapWithBoundary } from "../../events/subscribe-helpers.js";
import { withSubscriberId } from "../../events/subscriberIdentity.js";
import { bootError } from "../../utils/bootError.js";
import type { HandlerDurabilityFact } from "./graph.js";
import { resolveModuleArm } from "./resolve.js";
import type { ArcModule, EventHandlerDefinition } from "./types.js";

/** Minimal view of the event bus the handlers arm needs (arc's `fastify.events`). */
interface EventBusLike {
  subscribe(pattern: string, handler: EventHandler): Promise<() => void> | (() => void);
}

/**
 * Subscribe every module's `eventHandlers` in dependency order (pass the
 * `orderModules`-sorted list). Returns the ordered list of unsubscribe
 * functions so the caller can tear them down at shutdown BEFORE module
 * `onClose` (while module deps are still alive). Fails at boot on:
 *   - a duplicate NAMED handler across modules (attributing both owners);
 *   - a module declaring handlers while the event subsystem is unavailable.
 * Resolves factory contributions (after bootstraps) so a handler can close over
 * booted engines rather than a global getter.
 */
export async function subscribeModuleEventHandlers(
  fastify: FastifyInstance,
  modules: readonly ArcModule[],
  /** Per-module handler counts, so descriptors never re-resolve the factories. */
  countsByModule?: Map<string, number>,
  consumedByModule?: Map<string, string[]>,
  /** Per-module handler facts for the durability check. */
  handlersByModule?: Map<string, HandlerDurabilityFact[]>,
  /** This process's role, runtime and transport delivery: decides each handler's placement. */
  placement?: PlacementContext,
): Promise<Array<() => void | Promise<void>>> {
  const unsubscribes: Array<() => void | Promise<void>> = [];
  const owner = new Map<string, string>();
  const skipped: string[] = [];
  const undeclaredHere: string[] = [];
  const processOnCompeting: string[] = [];
  try {
    for (const m of modules) {
      const handlers = await resolveModuleArm(m, "eventHandlers", m.eventHandlers, fastify);
      countsByModule?.set(m.name, handlers.length);
      if (handlers.length === 0) continue;
      const bus = (fastify as { events?: EventBusLike }).events;
      if (!bus) {
        throw bootError({
          code: "module-events-unavailable",
          module: m.name,
          message: `[arc] module "${m.name}" declares eventHandlers but the event subsystem is unavailable (fastify.events). Enable arcPlugins.events.`,
          fix: "enable arcPlugins.events, or drop the module's eventHandlers",
        });
      }
      for (const [index, def] of handlers.entries()) {
        if (def.name !== undefined) {
          const prior = owner.get(def.name);
          if (prior !== undefined) {
            throw bootError({
              code: "duplicate-event-handler",
              module: m.name,
              message: `[arc] duplicate event-handler name "${def.name}" — declared by module "${prior}" and module "${m.name}". Named event handlers must be unique across the module graph; prefix names with the owning module.`,
              fix: "rename one of the handlers; prefix names with the owning module",
            });
          }
          owner.set(def.name, m.name);
        }
        const patterns = Array.isArray(def.event) ? def.event : [def.event as string];
        if (def.durability === "retry" && def.boundary) {
          throw bootError({
            code: "event-handler-retry-with-boundary",
            module: m.name,
            message: `[arc] event handler "${def.name ?? patterns.join(",")}" in module "${m.name}" declares durability 'retry' and a boundary — a boundary swallows, so it is 'boundary'.`,
            fix: "drop the boundary for durability 'retry', or declare durability 'boundary'",
          });
        }
        const label = handlerLabel(def, m.name, patterns, index);
        const identity = def.name ?? [...patterns].sort().join(",");
        if (
          !def.name &&
          handlers.some(
            (other) =>
              other !== def &&
              !other.name &&
              (Array.isArray(other.event) ? [...other.event] : [other.event as string])
                .sort()
                .join(",") === identity,
          )
        ) {
          throw bootError({
            code: "ambiguous-event-handlers",
            module: m.name,
            message: `[arc] module "${m.name}" has ambiguous unnamed event handlers for "${identity}" — give each handler a stable name.`,
            fix: "give each event handler a stable name",
          });
        }
        const handler = withSubscriberId(
          `${m.name}:${identity}`,
          applyBoundary(def, m.name, label, fastify),
        );
        handlersByModule?.set(m.name, [
          ...(handlersByModule.get(m.name) ?? []),
          {
            label,
            patterns,
            ...(def.durability !== undefined ? { durability: def.durability } : {}),
          },
        ]);
        consumedByModule?.set(m.name, [...(consumedByModule.get(m.name) ?? []), ...patterns]);
        const decision = placement
          ? decidePlacement(def.placement, placement)
          : { subscribe: true as const };
        if (!decision.subscribe) {
          // Still a consumer of the graph (another role runs it); never subscribed here.
          skipped.push(label);
          continue;
        }
        if ("note" in decision && decision.note === "undeclared-here") undeclaredHere.push(label);
        if ("note" in decision && decision.note === "process-on-competing")
          processOnCompeting.push(label);
        for (const pattern of patterns) {
          unsubscribes.push(await bus.subscribe(pattern, handler));
        }
      }
    }
    if (placement) reportPlacement(fastify, placement, skipped, undeclaredHere, processOnCompeting);
    return unsubscribes;
  } catch (err) {
    const rollbackErrors = await unsubscribeModuleEventHandlers(unsubscribes);
    for (const rollbackError of rollbackErrors) {
      fastify.log.error(
        { err: rollbackError },
        "[arc] module event-handler activation rollback failed",
      );
    }
    throw err;
  }
}

/**
 * One boot line per placement outcome, so a misdeployed process is legible from its first lines
 * (the same discipline as skipped schedule arms). `undeclared: 'error'` refuses the boot.
 */
function reportPlacement(
  fastify: FastifyInstance,
  ctx: PlacementContext,
  skipped: readonly string[],
  undeclaredHere: readonly string[],
  processOnCompeting: readonly string[],
): void {
  if (skipped.length > 0) {
    fastify.log.info(
      { role: ctx.role, skipped },
      `[arc] role '${ctx.role}': ${skipped.length} side-effect event handler(s) (placement 'once') not subscribed here — ` +
        "a process with a side-effect role runs them",
    );
  }
  if (undeclaredHere.length > 0) {
    const mode = ctx.options?.undeclared ?? "warn";
    const message =
      `[arc] role '${ctx.role}' on a broadcast transport: ${undeclaredHere.length} event handler(s) declare no placement, ` +
      "so they run in THIS process and in every other one (a side effect then runs once per process). Declare " +
      "placement 'once' (side effect: runs in the worker) or 'process' (this process's own cache): " +
      undeclaredHere.join(", ");
    if (mode === "error") {
      throw bootError({
        code: "event-handler-placement-undeclared",
        message,
        fix: "declare placement 'once' or 'process' on each named handler",
      });
    }
    if (mode === "warn") fastify.log.warn({ role: ctx.role, handlers: undeclaredHere }, message);
  }
  if (processOnCompeting.length > 0) {
    fastify.log.warn(
      { handlers: processOnCompeting },
      `[arc] ${processOnCompeting.length} event handler(s) declare placement 'process' on a consumer-group transport, ` +
        "which delivers each event to ONE process: the other processes' state is never refreshed. Carry these " +
        "events on a broadcast transport too.",
    );
  }
}

/**
 * The name a subscriber's errors and logs carry: its declared `name`, else
 * `<module>:<patterns>#<index in the module's handlers>` — unique, so two unnamed
 * subscribers of one event stay distinguishable in a dead-lettered row.
 */
function handlerLabel(
  def: EventHandlerDefinition,
  moduleName: string,
  patterns: readonly string[],
  index: number,
): string {
  return def.name ?? `${moduleName}:${patterns.join(",")}#${index}`;
}

/**
 * Without a boundary, attribute the handler's errors to `label` and let them reach the transport —
 * that is what makes the durable path work (unacked → redelivered → DLQ), and the label is what
 * names the subscriber in the outbox's `lastError`. With the opt-in boundary, failures are logged
 * under the handler's name (`<module>.<pattern>` when unnamed) and swallowed, so the original error
 * reaches the boundary's `onError` untouched.
 */
function applyBoundary(
  def: EventHandlerDefinition,
  moduleName: string,
  label: string,
  fastify: FastifyInstance,
): EventHandler {
  const boundary = def.boundary ?? def.durability === "boundary";
  if (!boundary) return wrapWithAttribution(def.handler, label);
  const onError = typeof boundary === "object" ? boundary.onError : undefined;
  return wrapWithBoundary(def.handler, {
    logger: fastify.log,
    name: def.name ?? `${moduleName}.${String(def.event)}`,
    ...(onError ? { onError } : {}),
  });
}

/** Best-effort reverse-order teardown; every unsubscribe is attempted. */
export async function unsubscribeModuleEventHandlers(
  unsubscribes: readonly (() => void | Promise<void>)[],
): Promise<unknown[]> {
  const errors: unknown[] = [];
  for (let index = unsubscribes.length - 1; index >= 0; index--) {
    try {
      await unsubscribes[index]?.();
    } catch (err) {
      errors.push(err);
    }
  }
  return errors;
}
