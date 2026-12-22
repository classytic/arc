/**
 * `EventOutbox` recovers by itself from a slow delivery, a slow claim and a clock move,
 * and never publishes a row another claimant may hold.
 *
 * Both clocks are driven by hand: `clock.pass(ms)` is time passing (both move),
 * `clock.jumpWall(ms)` is a wall-clock correction (only `Date` moves).
 */
import type { OutboxClaimOptions } from "@classytic/primitives/outbox";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createEvent,
  type DomainEvent,
  type EventTransport,
} from "../../src/events/EventTransport.js";
import { EventOutbox, MemoryOutboxStore } from "../../src/events/outbox.js";

const LEASE_MS = 30_000;
const EIGHT_DAYS_MS = 8 * 24 * 60 * 60 * 1000;

const clock = {
  mono: 0,
  wall: 0,
  pass(ms: number) {
    this.mono += ms;
    this.wall += ms;
  },
  jumpWall(ms: number) {
    this.wall += ms;
  },
};

beforeEach(() => {
  clock.mono = 1_000;
  clock.wall = 1_800_000_000_000;
  vi.spyOn(performance, "now").mockImplementation(() => clock.mono);
  vi.spyOn(Date, "now").mockImplementation(() => clock.wall);
});
afterEach(() => vi.restoreAllMocks());

async function seed(store: MemoryOutboxStore, n: number): Promise<string[]> {
  const ids: string[] = [];
  for (let i = 0; i < n; i++) {
    const event = createEvent("order:created", { n: i });
    ids.push(event.meta.id);
    await store.save(event);
  }
  return ids;
}

/** `deliver` runs once per event; `many` adds `publishMany` (the batched relay path). */
function transportOf(deliver: (e: DomainEvent) => void, many: boolean): EventTransport {
  const publish = async (event: DomainEvent) => deliver(event);
  return {
    name: "t",
    publish,
    ...(many
      ? {
          publishMany: async (events: readonly DomainEvent[]) => {
            const out = new Map<string, Error | null>();
            for (const e of events) {
              try {
                deliver(e);
                out.set(e.meta.id, null);
              } catch (err) {
                out.set(e.meta.id, err as Error);
              }
            }
            return out;
          },
        }
      : {}),
  } as EventTransport;
}

/** Records the `limit` of every claim. */
function spyLimits(store: MemoryOutboxStore, onClaim?: (limit: number) => void): number[] {
  const limits: number[] = [];
  const claim = store.claimPendingFenced.bind(store);
  store.claimPendingFenced = async (o?: OutboxClaimOptions) => {
    const claimed = await claim(o);
    limits.push(o?.limit ?? -1);
    onClaim?.(o?.limit ?? -1);
    return claimed;
  };
  return limits;
}

describe.each([
  ["publishMany", true],
  ["publish only", false],
])("EventOutbox recovery (%s)", (_name, many) => {
  it("after one delivery that outlasts the lease, every pass delivers and claims double to a full batch", async () => {
    const store = new MemoryOutboxStore();
    await seed(store, 1);
    const limits = spyLimits(store);
    let cost = 35_000;
    const outbox = new EventOutbox({
      store,
      transport: transportOf(() => clock.pass(cost), many),
      leaseMs: LEASE_MS,
    });
    await outbox.relayBatch(); // the slow one
    cost = 1;
    await seed(store, 300);

    const relayed: number[] = [];
    for (let i = 0; i < 8; i++) relayed.push((await outbox.relayBatch()).relayed);

    expect(limits.slice(1)).toEqual([1, 2, 4, 8, 16, 32, 64, 100]);
    expect(relayed).toEqual([1, 2, 4, 8, 16, 32, 64, 100]);
  });

  it("a delivery slower than the lease on EVERY pass still moves one event per pass", async () => {
    const store = new MemoryOutboxStore();
    await seed(store, 4);
    const outbox = new EventOutbox({
      store,
      transport: transportOf(() => clock.pass(35_000), many),
      leaseMs: LEASE_MS,
      batchSize: 1,
    });
    for (let i = 0; i < 4; i++) expect((await outbox.relayBatch()).relayed).toBe(1);
    expect(await store.countByStatus("delivered")).toBe(4);
  });

  it("a forward wall-clock jump during a delivery leaves the claim size alone", async () => {
    const store = new MemoryOutboxStore();
    await seed(store, 1);
    const limits = spyLimits(store);
    let jump = EIGHT_DAYS_MS;
    const outbox = new EventOutbox({
      store,
      transport: transportOf(() => {
        clock.pass(1);
        clock.jumpWall(jump);
        jump = 0;
      }, many),
      leaseMs: LEASE_MS,
    });
    await outbox.relayBatch();
    await seed(store, 100);
    const next = await outbox.relayBatch();

    expect(limits).toEqual([100, 100]);
    expect(next.relayed).toBe(100);
  });

  it("a claim that alone outlasts the lease shrinks the next claims until rows are published", async () => {
    const store = new MemoryOutboxStore();
    await seed(store, 100);
    // 400 ms per claimed row: a full batch takes 40 s to claim on a 30 s lease.
    spyLimits(store, (limit) => clock.pass(limit * 400));
    const outbox = new EventOutbox({
      store,
      transport: transportOf(() => clock.pass(1), many),
      leaseMs: LEASE_MS,
    });

    const first = await outbox.relayBatch();
    expect(first).toMatchObject({ relayed: 0, leaseDeferred: 100 });
    clock.pass(LEASE_MS);
    expect((await outbox.relayBatch()).relayed).toBeGreaterThan(0);
  });

  it("an event that fails slowly every time does not hold back the healthy ones behind it", async () => {
    const store = new MemoryOutboxStore();
    const [poison] = await seed(store, 4);
    const outbox = new EventOutbox({
      store,
      transport: transportOf((e) => {
        if (e.meta.id !== poison) return;
        clock.pass(35_000);
        throw new Error("timed out");
      }, many),
      leaseMs: LEASE_MS,
      batchSize: 1,
    });
    for (let i = 0; i < 12; i++) {
      await outbox.relayBatch();
      clock.pass(500);
    }
    expect(await store.countByStatus("delivered")).toBe(3);
    expect(store._getEntry(poison as string)?.status).toBe("pending");
  });

  it("a deferred claim is not counted as a delivery attempt by the failure policy", async () => {
    const store = new MemoryOutboxStore();
    const [id] = await seed(store, 1);
    let claimCost = LEASE_MS;
    spyLimits(store, () => clock.pass(claimCost));
    const seen: number[] = [];
    const outbox = new EventOutbox({
      store,
      transport: transportOf(() => {
        throw new Error("down");
      }, many),
      leaseMs: LEASE_MS,
      failurePolicy: ({ attempts }) => {
        seen.push(attempts);
        return attempts >= 3 ? { deadLetter: true } : {};
      },
    });
    for (let i = 0; i < 4; i++) expect((await outbox.relayBatch()).leaseDeferred).toBe(1);
    claimCost = 0;
    clock.pass(LEASE_MS);

    await outbox.relayBatch();
    expect(store._getEntry(id as string)?.status).toBe("pending");
    await outbox.relayBatch();
    await outbox.relayBatch();
    expect(seen).toEqual([1, 2, 3]);
    expect(store._getEntry(id as string)?.status).toBe("dead_letter");
  });
});

describe("EventOutbox — the lease holds across clock moves", () => {
  it("a wall clock moved back does not extend the lease a relay publishes under", async () => {
    const store = new MemoryOutboxStore();
    await seed(store, 5);
    const outbox = new EventOutbox({
      store,
      transport: transportOf(() => {
        clock.pass(10_000);
        clock.jumpWall(-10_000);
      }, false),
      leaseMs: LEASE_MS,
    });
    // 80% of 30 s is 24 s: the third 10 s delivery would end past it.
    expect(await outbox.relayBatch()).toMatchObject({ relayed: 2, leaseDeferred: 3 });
  });

  it("a wall clock moved forward mid-pass stops the pass: another relay already sees the rows free", async () => {
    const store = new MemoryOutboxStore();
    const ids = await seed(store, 3);
    const published: string[] = [];
    const other = new EventOutbox({
      store,
      transport: transportOf((e) => void published.push(e.meta.id), false),
      leaseMs: LEASE_MS,
      consumerId: "other",
    });
    let otherPass: Promise<unknown> | undefined;
    const first = new EventOutbox({
      store,
      transport: {
        name: "t",
        publish: async (e: DomainEvent) => {
          published.push(e.meta.id);
          if (otherPass !== undefined) return;
          clock.jumpWall(EIGHT_DAYS_MS);
          otherPass = other.relayBatch();
          await otherPass;
        },
      } as EventTransport,
      leaseMs: LEASE_MS,
      consumerId: "first",
    });

    expect((await first.relayBatch()).leaseDeferred).toBe(2);
    // Only the delivery in flight at the jump is repeated.
    expect(published.filter((id) => id === ids[1])).toHaveLength(1);
    expect(published.filter((id) => id === ids[2])).toHaveLength(1);
  });

  it("publishMany is given only the rows that fit what a slow claim left of the lease", async () => {
    const store = new MemoryOutboxStore();
    await seed(store, 10);
    let claimCost = 0;
    spyLimits(store, () => clock.pass(claimCost));
    const outbox = new EventOutbox({
      store,
      transport: transportOf(() => clock.pass(1_000), true),
      leaseMs: LEASE_MS,
    });
    await outbox.relayBatch(); // measures 1 s per event
    await seed(store, 15);
    claimCost = 20_000;
    const startedAt = clock.mono;

    const r = await outbox.relayBatch();
    expect(clock.mono - startedAt).toBeLessThanOrEqual(LEASE_MS);
    expect(r).toMatchObject({ relayed: 4, leaseDeferred: 11, ownershipMismatches: 0 });
  });
});
