/**
 * Pressure signals arc can build from a driver's own events, held structurally (arc imports no driver).
 *
 * `mongoPoolWaitSignal`: requests waiting for a MongoDB connection, from the driver's connection-pool monitoring
 * events (CMAP: `connectionCheckOutStarted`, `connectionCheckedOut`, `connectionCheckOutFailed`). A request that
 * waits for a connection is work the database cannot take yet; event-loop pressure sees it only once it is late.
 * Pinned by `tests/plugins/pressure-signals.test.ts`.
 */
import { bootError } from "../utils/bootError.js";
import type { PressureSignal } from "./pressure.js";

/** What the signal reads: a MongoDB driver client (`mongoose.connection.getClient()` fits). */
export interface PoolEventSource {
  on(event: string, listener: (...args: unknown[]) => void): unknown;
  off?(event: string, listener: (...args: unknown[]) => void): unknown;
  removeListener?(event: string, listener: (...args: unknown[]) => void): unknown;
}

export interface MongoPoolWaitOptions {
  /** Waiting requests that read as fully saturated (1). Default 50. */
  readonly saturatedAt?: number;
  /** Signal name in the snapshot. Default `mongo-pool-wait`. */
  readonly name?: string;
}

export interface DetachableSignal extends PressureSignal {
  /** Stop listening (the client outlives the signal in tests and restarts). */
  detach(): void;
  /** Requests waiting for a connection right now. */
  waiting(): number;
}

export function mongoPoolWaitSignal(
  client: PoolEventSource,
  options: MongoPoolWaitOptions = {},
): DetachableSignal {
  const saturatedAt = options.saturatedAt ?? 50;
  if (!(saturatedAt > 0))
    throw bootError({
      code: "pressure-option-invalid",
      message: `mongoPoolWaitSignal: saturatedAt must be a positive number (got ${String(saturatedAt)}).`,
      fix: "pass a positive number for saturatedAt, or omit it for the default (50)",
    });
  let waiting = 0;
  const started = () => {
    waiting += 1;
  };
  const ended = () => {
    waiting = Math.max(0, waiting - 1);
  };
  const listeners: Array<[string, () => void]> = [
    ["connectionCheckOutStarted", started],
    ["connectionCheckedOut", ended],
    ["connectionCheckOutFailed", ended],
  ];
  for (const [event, listener] of listeners) client.on(event, listener);
  return {
    name: options.name ?? "mongo-pool-wait",
    read: () => waiting / saturatedAt,
    waiting: () => waiting,
    detach() {
      for (const [event, listener] of listeners)
        (client.off ?? client.removeListener)?.call(client, event, listener);
    },
  };
}
