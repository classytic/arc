/**
 * Durable invalidation: batches persist in an outbox store and a relay delivers them with retry, so a CDN
 * outage or a restart between enqueue and delivery does not leave content stale.
 */

import { createEvent } from "@classytic/primitives/events";
import { MemoryOutboxStore } from "@classytic/primitives/memory-outbox";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type CachePurger,
  durableDelivery,
  httpCachePlugin,
  INVALIDATE_EVENT,
} from "../../src/http-cache/index.js";

const apps: FastifyInstance[] = [];
afterEach(async () => {
  for (const a of apps.splice(0)) await a.close().catch(() => {});
});

function flakyPurger(failures: number) {
  const calls: string[][] = [];
  let left = failures;
  const purger: CachePurger = {
    name: "flaky",
    purgeTags: async (tags) => {
      calls.push([...tags]);
      if (left-- > 0) throw new Error("cdn down");
    },
  };
  return { purger, calls };
}

async function boot(store: MemoryOutboxStore, purger: CachePurger, maxAttempts = 3) {
  const a = Fastify({ logger: false });
  await a.register(httpCachePlugin, {
    purger,
    batchWindowMs: 60_000,
    delivery: durableDelivery({ store, pollMs: 60_000, maxAttempts, retryDelayMs: () => 0 }),
  });
  await a.ready();
  apps.push(a);
  return a;
}

describe("durableDelivery", () => {
  it("persists the batch, then delivers it through the relay", async () => {
    const store = new MemoryOutboxStore();
    const { purger, calls } = flakyPurger(0);
    const a = await boot(store, purger);
    a.httpCache.invalidate(["catalog", "course:1"]);
    await a.httpCache.flush();
    expect(calls).toEqual([["catalog", "course:1"]]);
    expect(a.httpCache.stats().purges).toMatchObject({ enqueued: 1, sent: 1, failed: 0 });
  });

  it("writes a named event to the store", async () => {
    const store = new MemoryOutboxStore();
    const save = vi.spyOn(store, "save");
    const a = await boot(store, flakyPurger(0).purger);
    a.httpCache.invalidate("catalog");
    await a.httpCache.flush();
    expect(save).toHaveBeenCalledWith(
      expect.objectContaining({
        type: INVALIDATE_EVENT,
        payload: { tags: ["catalog"], mode: "hard" },
      }),
      undefined,
    );
  });

  it("retries a failed purge until the CDN accepts it", async () => {
    const store = new MemoryOutboxStore();
    const { purger, calls } = flakyPurger(2);
    const a = await boot(store, purger, 5);
    a.httpCache.invalidate("catalog");
    for (let i = 0; i < 4; i++) await a.httpCache.flush();
    expect(calls).toHaveLength(3);
    expect(a.httpCache.stats().purges).toMatchObject({ failed: 2, sent: 1 });
    expect(await store.getPending(10)).toEqual([]);
  });

  it("dead-letters a batch after maxAttempts instead of retrying forever", async () => {
    const store = new MemoryOutboxStore();
    const { purger, calls } = flakyPurger(100);
    const a = await boot(store, purger, 2);
    a.httpCache.invalidate("catalog");
    await a.httpCache.flush();
    await a.httpCache.flush();
    await a.httpCache.flush();
    expect(calls).toHaveLength(2);
    const dead = await store.getDeadLettered?.(10);
    expect(dead?.map((d) => (d.event.payload as { tags: string[] }).tags)).toEqual([["catalog"]]);
  });

  it("survives a restart: a batch the first process could not deliver is delivered by the next", async () => {
    const store = new MemoryOutboxStore();
    const down = flakyPurger(100);
    const first = await boot(store, down.purger, 10);
    first.httpCache.invalidate("course:7");
    await first.httpCache.flush();
    await first.close();
    apps.splice(apps.indexOf(first), 1);

    const up = flakyPurger(0);
    const second = await boot(store, up.purger, 10);
    await second.httpCache.flush();
    expect(up.calls).toEqual([["course:7"]]);
  });

  it("a crash inside the batch window loses nothing: the next process delivers it", async () => {
    const store = new MemoryOutboxStore();
    const crashed = await boot(store, flakyPurger(0).purger);
    crashed.httpCache.invalidate(["catalog", "course:1"]);
    // The process dies inside the 60 s window: no flush, no close, no timer.
    await vi.waitFor(async () => expect(await store.getPending(10)).toHaveLength(1));
    apps.splice(apps.indexOf(crashed), 1);

    const up = flakyPurger(0);
    const next = await boot(store, up.purger);
    await next.httpCache.flush();
    expect(up.calls).toEqual([["catalog", "course:1"]]);
  });

  it("batches at delivery: one purge per mode for every persisted invalidation, de-duplicated", async () => {
    const store = new MemoryOutboxStore();
    const { purger, calls } = flakyPurger(0);
    const a = await boot(store, purger);
    a.httpCache.invalidate(["catalog", "course:1"]);
    a.httpCache.invalidate(["course:1", "course:2"], { mode: "soft" });
    await a.httpCache.flush();
    // A purger without soft purge receives everything hard, once per tag.
    expect(calls).toEqual([["catalog", "course:1", "course:2"]]);
    expect(await store.getPending(10)).toEqual([]);
    expect(a.httpCache.stats().purges).toMatchObject({ enqueued: 2, sent: 1, failed: 0 });
  });

  it("refuses an unusable configuration", () => {
    expect(() => durableDelivery({ store: undefined as never })).toThrow("store");
    expect(() => durableDelivery({ store: new MemoryOutboxStore(), maxAttempts: 0 })).toThrow(
      "maxAttempts",
    );
  });
});

describe("durableDelivery follows the process role", () => {
  async function bootRole(role: "api" | "all", store: MemoryOutboxStore, purger: CachePurger) {
    const { createApp } = await import("../../src/factory/createApp.js");
    const a = await createApp({
      preset: "testing",
      logger: false,
      auth: false,
      role,
      plugins: async (f: FastifyInstance) => {
        await f.register(httpCachePlugin, {
          purger,
          batchWindowMs: 60_000,
          delivery: durableDelivery({ store, pollMs: 10, retryDelayMs: () => 0 }),
        });
        f.post("/write", async (request) => {
          request.server.httpCache.invalidate("catalog");
          return { ok: true };
        });
      },
    } as Parameters<typeof createApp>[0]);
    apps.push(a);
    await a.ready();
    return a;
  }

  it("role 'api' runs no relay timer: a row left in the store waits for a request or a drain", async () => {
    const store = new MemoryOutboxStore();
    await store.save(createEvent(INVALIDATE_EVENT, { tags: ["stale"], mode: "hard" }));
    const { purger, calls } = flakyPurger(0);
    await bootRole("api", store, purger);
    await new Promise((r) => setTimeout(r, 60));
    expect(calls).toEqual([]);
  });

  it("role 'all' relays it on the timer", async () => {
    const store = new MemoryOutboxStore();
    await store.save(createEvent(INVALIDATE_EVENT, { tags: ["stale"], mode: "hard" }));
    const { purger, calls } = flakyPurger(0);
    await bootRole("all", store, purger);
    await vi.waitFor(() => expect(calls).toEqual([["stale"]]), { timeout: 1_000 });
  });

  it("role 'api' behind toFetchHandler: the purge is done when the Response resolves", async () => {
    const { toFetchHandler } = await import("../../src/factory/edge.js");
    const store = new MemoryOutboxStore();
    const { purger, calls } = flakyPurger(0);
    const a = await bootRole("api", store, purger);
    const res = await toFetchHandler(a)(new Request("http://arc.test/write", { method: "POST" }));
    expect(res.status).toBe(200);
    expect(calls).toEqual([["catalog"]]);
  });
});
