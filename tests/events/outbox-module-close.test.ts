/** Closing the app starts no relay pass queued behind a slow delivery, and still finishes quick ones. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { createEvent, type EventTransport } from "../../src/events/EventTransport.js";
import { MemoryOutboxStore } from "../../src/events/outbox.js";
import { createOutboxModule, type OutboxModuleExports } from "../../src/events/outbox-module.js";
import { createApp } from "../../src/factory/createApp.js";

afterEach(() => vi.restoreAllMocks());

const event = (n: number) => createEvent("order:created", { n });

async function boot(publish: EventTransport["publish"], relayEveryMs = 600_000) {
  const store = new MemoryOutboxStore();
  const outbox = createOutboxModule({
    store,
    transport: { name: "t", publish } as unknown as EventTransport,
    runOnStart: false,
    bootCheck: false,
    relayEveryMs,
  });
  const app = await createApp({ preset: "testing", auth: false, logger: false, modules: [outbox] });
  await app.ready();
  const { requestDrain, drain } = app.arc.modules.outbox as OutboxModuleExports;
  return { app, store, requestDrain, drain };
}

/** One delivery held open; `finish` ends it `ms` later on the monotonic clock. */
function slowDelivery() {
  let settle: () => void = () => {};
  const publish = vi.fn(() => new Promise<void>((resolve) => (settle = resolve)));
  const now = performance.now.bind(performance);
  return {
    publish,
    finish: (ms: number) => {
      vi.spyOn(performance, "now").mockImplementation(() => now() + ms);
      settle();
    },
  };
}

describe("createOutboxModule — closing the app", () => {
  it.each(["nudge", "typed nudge", "drain"] as const)(
    "a %s waiting behind a slow delivery does not start after it",
    async (kind) => {
      const slow = slowDelivery();
      const { app, store, requestDrain, drain } = await boot(slow.publish);
      await store.save(event(1));
      requestDrain(kind === "typed nudge" ? { types: ["order:created"] } : undefined);
      await vi.waitFor(() => expect(slow.publish).toHaveBeenCalledTimes(1));
      await store.save(event(2));
      if (kind === "drain") void drain();
      else requestDrain(kind === "typed nudge" ? { types: ["order:created"] } : undefined);

      const closed = app.close();
      await new Promise((r) => setTimeout(r, 20));
      slow.finish(6_000);
      await closed;

      expect(slow.publish).toHaveBeenCalledTimes(1);
      expect(await store.countByStatus("delivered")).toBe(1);
      expect(await store.countByStatus("pending")).toBe(1);
    },
  );

  it("a pass queued behind a quick delivery still runs before the app is closed", async () => {
    const publish = vi.fn(() => new Promise<void>((r) => setTimeout(r, 30)));
    const { app, store, requestDrain } = await boot(publish);
    await store.save(event(1));
    requestDrain();
    await vi.waitFor(() => expect(publish).toHaveBeenCalledTimes(1));
    await store.save(event(2));
    requestDrain();
    await app.close();
    expect(await store.countByStatus("delivered")).toBe(2);
  });
});
