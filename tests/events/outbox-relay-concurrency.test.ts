/**
 * Parallel delivery in one relay pass: bounded, in claim order per key, each row settled as it
 * finishes, and the lease, failure and shutdown rules of the one-at-a-time pass unchanged.
 */
import type { OutboxStore } from "@classytic/primitives/outbox";
import type { RepositoryLike } from "@classytic/repo-core/adapter";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createEvent,
  type DomainEvent,
  type EventTransport,
  MemoryEventTransport,
} from "../../src/events/EventTransport.js";
import { EventOutbox, MemoryOutboxStore } from "../../src/events/outbox.js";
import { createOutboxModule, type OutboxModuleExports } from "../../src/events/outbox-module.js";
import { repositoryAsOutboxStore } from "../../src/events/repository-outbox-adapter.js";
import { createApp } from "../../src/factory/createApp.js";
import { type Deferred, deferred, flushPromises } from "../_support/deferred.js";

afterEach(() => vi.restoreAllMocks());

const event = (id: string, meta: Partial<DomainEvent["meta"]> = {}) =>
  createEvent("order:changed", { id }, { id, ...meta });
const statusOf = (store: MemoryOutboxStore, id: string) => store._getEntry(id)?.status;

/** Every delivery is held open until the test finishes it. */
function heldTransport() {
  const started: string[] = [];
  const open = new Map<string, Deferred>();
  return {
    started,
    transport: {
      name: "held",
      publish: (e: DomainEvent) => {
        started.push(e.meta.id);
        const d = deferred();
        open.set(e.meta.id, d);
        return d.promise;
      },
    } as EventTransport,
    async finish(id: string, error?: Error) {
      if (error) open.get(id)?.reject(error);
      else open.get(id)?.resolve();
      open.delete(id);
      await flushPromises();
    },
    openIds: () => [...open.keys()],
  };
}

async function seeded(events: readonly DomainEvent[]): Promise<MemoryOutboxStore> {
  const store = new MemoryOutboxStore();
  for (const e of events) await store.save(e);
  return store;
}

describe("in-process transport", () => {
  it("acknowledges each row as its handlers finish, not after the batch", async () => {
    const store = await seeded([event("a"), event("b")]);
    const transport = new MemoryEventTransport();
    let firstWhileSecondRuns: string | undefined;
    await transport.subscribe("order:changed", (e) => {
      if (e.meta.id === "b") firstWhileSecondRuns = statusOf(store, "a");
    });

    const r = await new EventOutbox({ store, transport }).relayBatch();

    expect(firstWhileSecondRuns).toBe("delivered");
    expect(r).toMatchObject({ relayed: 2, usedPublishMany: false });
  });

  it("an explicit usePublishMany: true still sends the batch", async () => {
    const store = await seeded([event("a")]);
    const transport = new MemoryEventTransport();
    const outbox = new EventOutbox({ store, transport, usePublishMany: true });
    expect((await outbox.relayBatch()).usedPublishMany).toBe(true);
  });
});

describe("concurrency", () => {
  it("defaults to one delivery at a time, in claim order", async () => {
    const held = heldTransport();
    const store = await seeded([
      event("a1", { resourceId: "a" }),
      event("b1", { resourceId: "b" }),
    ]);
    const pass = new EventOutbox({ store, transport: held.transport }).relayBatch();
    await flushPromises();
    expect(held.started).toEqual(["a1"]);
    await held.finish("a1");
    expect(held.started).toEqual(["a1", "b1"]);
    await held.finish("b1");
    await pass;
  });

  it("a slow delivery holds back only its own key, within the bound", async () => {
    const held = heldTransport();
    const store = await seeded([
      event("a1", { resourceId: "a" }),
      event("a2", { resourceId: "a" }),
      event("b1", { resourceId: "b" }),
      event("c1", { resourceId: "c" }),
      event("b2", { resourceId: "b" }),
    ]);
    const pass = new EventOutbox({
      store,
      transport: held.transport,
      concurrency: 2,
    }).relayBatch();
    await flushPromises();
    expect(held.started).toEqual(["a1", "b1"]);

    await held.finish("b1");
    expect(statusOf(store, "b1")).toBe("delivered");
    expect(held.openIds()).toEqual(["a1", "c1"]);
    await held.finish("c1");
    await held.finish("b2");
    expect(held.started).toEqual(["a1", "b1", "c1", "b2"]);
    expect(statusOf(store, "a1")).toBe("pending");

    await held.finish("a1");
    await held.finish("a2");
    expect(await pass).toMatchObject({ relayed: 5, attempted: 5 });
  });

  it("events with no key share one lane and keep their order", async () => {
    const held = heldTransport();
    const store = await seeded([event("n1"), event("n2"), event("k1", { partitionKey: "k" })]);
    const pass = new EventOutbox({
      store,
      transport: held.transport,
      concurrency: 8,
    }).relayBatch();
    await flushPromises();
    expect(held.started).toEqual(["n1", "k1"]);
    await held.finish("k1");
    await held.finish("n1");
    expect(held.started).toEqual(["n1", "k1", "n2"]);
    await held.finish("n2");
    await pass;
  });

  it("one partitionKey orders events of different resources", async () => {
    const held = heldTransport();
    const store = await seeded([
      event("order", { partitionKey: "order-1", resourceId: "ORD-1" }),
      event("parcel", { partitionKey: "order-1", resourceId: "FUL-9" }),
      event("other", { partitionKey: "order-2", resourceId: "ORD-2" }),
    ]);
    const pass = new EventOutbox({
      store,
      transport: held.transport,
      concurrency: 8,
    }).relayBatch();
    await flushPromises();
    expect(held.started).toEqual(["order", "other"]);
    await held.finish("order");
    expect(held.started).toEqual(["order", "other", "parcel"]);
    await held.finish("other");
    await held.finish("parcel");
    await pass;
  });

  it("the partitionKey a row was stored with wins over the event's own key", async () => {
    const rows = ["r1", "r2"].map((id) => ({
      _id: id,
      attempts: 1,
      fenceToken: 1,
      partitionKey: "tenant-A",
      event: event(id, { resourceId: id }),
    }));
    const repo = {
      create: async () => ({}),
      getOne: async () => null,
      getAll: async () => ({ data: rows }),
      deleteMany: async () => ({ deletedCount: 0 }),
      findOneAndUpdate: async (filter: unknown) =>
        rows.find((r) => JSON.stringify(filter).includes(r._id)) ?? null,
    } as unknown as RepositoryLike;
    const held = heldTransport();
    const pass = new EventOutbox({
      store: repositoryAsOutboxStore(repo),
      transport: held.transport,
      concurrency: 8,
    }).relayBatch();
    await flushPromises();
    expect(held.started).toEqual(["r1"]);
    await held.finish("r1");
    await held.finish("r2");
    await pass;
  });

  it.each([1, 4])(
    "with %i at a time, a failed row is retried and the next of its key is still delivered",
    async (concurrency) => {
      const store = await seeded([
        event("a1", { resourceId: "a" }),
        event("a2", { resourceId: "a" }),
      ]);
      const seen: string[] = [];
      const transport = {
        name: "t",
        publish: async (e: DomainEvent) => {
          seen.push(e.meta.id);
          if (e.meta.id === "a1") throw new Error("down");
        },
      } as EventTransport;
      const r = await new EventOutbox({ store, transport, concurrency }).relayBatch();
      expect(seen).toEqual(["a1", "a2"]);
      expect(r).toMatchObject({ relayed: 1, publishFailed: 1 });
      expect(statusOf(store, "a1")).toBe("pending");
    },
  );

  it("on a store without fail(), nothing starts after a failure and running rows settle", async () => {
    const held = heldTransport();
    const inner = await seeded(["a", "b", "c"].map((id) => event(id, { resourceId: id })));
    const store: OutboxStore = {
      save: (e) => inner.save(e),
      getPending: (n) => inner.getPending(n),
      acknowledge: (id) => inner.acknowledge(id),
    };
    const pass = new EventOutbox({
      store,
      transport: held.transport,
      concurrency: 2,
    }).relayBatch();
    await flushPromises();
    await held.finish("a", new Error("down"));
    await held.finish("b");
    expect(await pass).toMatchObject({ relayed: 1, publishFailed: 1 });
    expect(held.started).toEqual(["a", "b"]);
    expect(statusOf(inner, "c")).toBe("pending");
  });

  it("past the lease budget nothing more starts; the rest is deferred and keeps its attempts", async () => {
    let now = 1_000;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    const held = heldTransport();
    const store = await seeded(["a", "b", "c", "d"].map((id) => event(id, { resourceId: id })));
    const pass = new EventOutbox({
      store,
      transport: held.transport,
      concurrency: 2,
      leaseMs: 30_000,
    }).relayBatch();
    await flushPromises();
    now += 25_000;
    await held.finish("a");
    expect(held.started).toEqual(["a", "b"]);
    await held.finish("b");
    expect(await pass).toMatchObject({ relayed: 2, attempted: 4, leaseDeferred: 2 });
  });

  it("the next claim is sized to what the pass delivered in parallel", async () => {
    let now = 1_000;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    const held = heldTransport();
    const store = await seeded(["a", "b", "c", "d"].map((id) => event(id, { resourceId: id })));
    const claim = vi.spyOn(store, "claimPendingFenced");
    const outbox = new EventOutbox({
      store,
      transport: held.transport,
      concurrency: 4,
      leaseMs: 30_000,
    });
    const pass = outbox.relayBatch();
    await flushPromises();
    now += 4_000;
    for (const id of ["a", "b", "c", "d"]) await held.finish(id);
    await pass;
    await outbox.relayBatch();
    // Four rows in 4 s is 1 s a row: half the lease holds 15, not the 3 of a serial 4 s each.
    expect(claim.mock.calls[1]?.[0]?.limit).toBe(15);
  });

  it("a network batch is still one publishMany call", async () => {
    const store = await seeded(["a", "b"].map((id) => event(id, { resourceId: id })));
    const publishMany = vi.fn(
      async (events: readonly DomainEvent[]) => new Map(events.map((e) => [e.meta.id, null])),
    );
    const transport = { name: "kafka", publish: vi.fn(), publishMany } as unknown as EventTransport;
    const r = await new EventOutbox({ store, transport, concurrency: 4 }).relayBatch();
    expect(publishMany).toHaveBeenCalledTimes(1);
    expect(r).toMatchObject({ relayed: 2, usedPublishMany: true });
  });

  it("refuses a value that is not a positive integer, and a contradicting usePublishMany", () => {
    const store = new MemoryOutboxStore();
    for (const concurrency of [0, -1, 1.5, Number.NaN]) {
      expect(() => new EventOutbox({ store, concurrency })).toThrow(/concurrency must be/);
    }
    expect(() => new EventOutbox({ store, concurrency: 2, usePublishMany: true })).toThrow(
      /exclude each other/,
    );
  });
});

describe("createOutboxModule({ concurrency })", () => {
  it("delivers in parallel, and closing the app waits for every running delivery", async () => {
    const held = heldTransport();
    const store = await seeded(["a", "b", "c"].map((id) => event(id, { resourceId: id })));
    const outbox = createOutboxModule({
      store,
      transport: held.transport,
      concurrency: 3,
      runOnStart: false,
      bootCheck: false,
      relayEveryMs: 600_000,
    });
    const app = await createApp({
      preset: "testing",
      auth: false,
      logger: false,
      modules: [outbox],
    });
    await app.ready();
    (app.arc.modules.outbox as OutboxModuleExports).requestDrain();
    await vi.waitFor(() => expect(held.started).toEqual(["a", "b", "c"]));

    let closed = false;
    const closing = app.close().then(() => (closed = true));
    await held.finish("a");
    await held.finish("b");
    await new Promise((r) => setTimeout(r, 20));
    expect(closed).toBe(false);
    await held.finish("c");
    await closing;
    expect(await store.countByStatus("delivered")).toBe(3);
  });
});
