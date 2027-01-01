/** The one lane of events that carry no key: they keep their order among themselves. */
const NO_KEY = Symbol("no-key");

/**
 * Deliver `events` with at most `concurrency` running. Events with the same key never overlap and
 * start in array order; the oldest event whose key is free starts next, so `concurrency: 1` is
 * array order. `deliver` must not reject; resolving `true` starts nothing more. Resolves when every
 * started delivery settled, with the events `mayStart` refused (it is asked before each start).
 */
export async function deliverInKeyOrder<T>(
  events: readonly T[],
  options: {
    readonly concurrency: number;
    readonly keyOf: (event: T) => string | undefined;
    readonly mayStart: () => boolean;
    readonly deliver: (event: T) => Promise<boolean>;
  },
): Promise<{ readonly notStarted: readonly T[] }> {
  const queue = events.map((event) => ({ event, key: options.keyOf(event) ?? NO_KEY }));
  const busy = new Set<string | symbol>();
  const running = new Set<Promise<void>>();
  let stopped = false;
  let notStarted: readonly T[] = [];

  for (;;) {
    while (!stopped && running.size < options.concurrency) {
      const index = queue.findIndex((row) => !busy.has(row.key));
      const row = queue[index];
      if (!row) break;
      if (!options.mayStart()) {
        notStarted = queue.map((r) => r.event);
        stopped = true;
        break;
      }
      queue.splice(index, 1);
      busy.add(row.key);
      const run: Promise<void> = options.deliver(row.event).then((stop) => {
        if (stop) stopped = true;
        busy.delete(row.key);
        running.delete(run);
      });
      running.add(run);
    }
    if (running.size === 0) return { notStarted };
    await Promise.race(running);
  }
}
