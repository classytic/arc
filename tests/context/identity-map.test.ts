/**
 * The identity map's lifetime is the unit of work: one map per request, event delivery or job run, inherited by
 * awaited calls, closed when the unit ends, fresh for a retried attempt, absent outside any unit.
 */

import type { IdentityMapStore } from "@classytic/repo-core/identity-map";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { requestIdentityMap, withFreshIdentityMap } from "../../src/context/identityMap.js";
import { runWorkScope } from "../../src/context/workScope.js";
import { arcCorePlugin } from "../../src/core/arcCorePlugin.js";
import type { DomainEvent } from "../../src/events/EventTransport.js";
import { withRetry } from "../../src/events/retry.js";

const tick = () => new Promise((r) => setTimeout(r, 1));

describe("requestIdentityMap — lifetime", () => {
  it("is undefined outside a unit of work", () => {
    expect(requestIdentityMap()).toBeUndefined();
  });

  it("is one map for the whole unit, across awaits and a nested scope", async () => {
    await runWorkScope({ kind: "event", id: "e1" }, async () => {
      const first = requestIdentityMap();
      await tick();
      expect(first).toBeDefined();
      expect(requestIdentityMap()).toBe(first);
      await runWorkScope({ kind: "event", id: "e2" }, async () => {
        expect(requestIdentityMap()).toBe(first);
      });
    });
  });

  it("two units never share a map", async () => {
    const seen: (IdentityMapStore | undefined)[] = [];
    await Promise.all([
      runWorkScope({ kind: "event", id: "a" }, async () => seen.push(requestIdentityMap())),
      runWorkScope({ kind: "event", id: "b" }, async () => seen.push(requestIdentityMap())),
    ]);
    expect(seen[0]).not.toBe(seen[1]);
  });

  it("closes when the scope runWorkScope opened settles; a leaked continuation reads straight through", async () => {
    let map: IdentityMapStore | undefined;
    let leaked: Promise<IdentityMapStore | undefined> | undefined;
    await runWorkScope({ kind: "job", id: "j1" }, async () => {
      map = requestIdentityMap();
      leaked = new Promise((resolve) => setTimeout(() => resolve(requestIdentityMap()), 5));
    });
    expect(map?.closed).toBe(true);
    expect(await leaked).toBeUndefined();
  });

  it("a unit that never allocated a map does not allocate one after it ended", async () => {
    let leaked: Promise<IdentityMapStore | undefined> | undefined;
    await runWorkScope({ kind: "job", id: "j-none" }, async () => {
      leaked = new Promise((resolve) => setTimeout(() => resolve(requestIdentityMap()), 5));
    });
    expect(await leaked).toBeUndefined();
  });

  it("an HTTP request that never allocated a map does not allocate one after the response", async () => {
    const app = Fastify({ logger: false });
    await app.register(arcCorePlugin);
    let leaked: Promise<IdentityMapStore | undefined> | undefined;
    app.get("/late", async () => {
      leaked = new Promise((resolve) => setTimeout(() => resolve(requestIdentityMap()), 20));
      return { ok: true };
    });
    await app.inject({ method: "GET", url: "/late" });
    expect(await leaked).toBeUndefined();
    await app.close();
  });

  it("closes when a synchronous unit throws", () => {
    let map: IdentityMapStore | undefined;
    expect(() =>
      runWorkScope({ kind: "job", id: "j2" }, () => {
        map = requestIdentityMap();
        throw new Error("boom");
      }),
    ).toThrow("boom");
    expect(map?.closed).toBe(true);
  });

  it("withFreshIdentityMap runs with its own map and leaves the unit's open", async () => {
    await runWorkScope({ kind: "event", id: "e3" }, async () => {
      const outer = requestIdentityMap();
      let inner: IdentityMapStore | undefined;
      await withFreshIdentityMap(async () => {
        inner = requestIdentityMap();
      });
      expect(inner).toBeDefined();
      expect(inner).not.toBe(outer);
      expect(inner?.closed).toBe(true);
      expect(outer?.closed).toBe(false);
      expect(requestIdentityMap()).toBe(outer);
    });
  });
});

describe("withRetry — a retried attempt reads afresh", () => {
  it("gives every attempt after the first its own map", async () => {
    const maps: (IdentityMapStore | undefined)[] = [];
    let calls = 0;
    const handler = withRetry(
      async () => {
        maps.push(requestIdentityMap());
        calls++;
        if (calls < 3) throw new Error("transient");
      },
      { maxRetries: 3, backoffMs: 1, maxBackoffMs: 1, logger: { warn() {}, error() {} } as never },
    );
    const event = { type: "x.happened", payload: {}, meta: { id: "m1" } } as unknown as DomainEvent;
    await runWorkScope({ kind: "event", id: "m1" }, () => handler(event));
    expect(maps).toHaveLength(3);
    expect(new Set(maps).size).toBe(3);
  });
});

describe("requestIdentityMap — an HTTP request is a unit", () => {
  let app: FastifyInstance;
  afterEach(async () => {
    await app?.close();
  });

  it("each request gets its own map, closed once the response is sent", async () => {
    app = Fastify({ logger: false });
    await app.register(arcCorePlugin);
    const maps: (IdentityMapStore | undefined)[] = [];
    app.get("/m", async () => {
      const map = requestIdentityMap();
      maps.push(map);
      return { open: map !== undefined && !map.closed };
    });
    const first = await app.inject({ method: "GET", url: "/m" });
    await app.inject({ method: "GET", url: "/m" });
    expect(first.json()).toEqual({ open: true });
    expect(maps[0]).not.toBe(maps[1]);
    expect(maps[0]?.closed).toBe(true);
    expect(maps[1]?.closed).toBe(true);
  });
});
