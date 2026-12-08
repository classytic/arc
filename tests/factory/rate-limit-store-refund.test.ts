/**
 * The store fallback serves `@fastify/rate-limit`'s non-counting calls: `{ increment: false }`
 * (`read`) and `{ refund: true }` (`decr`, >= 11.3), shared and degraded. A refund never refuses:
 * under `deny` / `allow` it is a no-op while the shared store is down.
 */
import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "../../src/factory/createApp.js";
import {
  createFallbackStore,
  type RateLimitStoreLike,
} from "../../src/factory/security/rateLimitStore.js";

type Res = { current: number; ttl: number };
type Cb = (err: Error | null, res?: Res) => void;

/** A shared store with the full 11.3 contract, switchable down; each child counts apart (as Redis prefixes do). */
function sharedStore() {
  const counts = new Map<string, number>();
  const state = { down: false, decrCalls: 0, children: 0 };
  class Store implements RateLimitStoreLike {
    private readonly ns: string;
    constructor(ns = "") {
      this.ns = ns;
    }
    incr(key: string, cb: Cb) {
      if (state.down) return cb(new Error("store down"));
      const k = this.ns + key;
      counts.set(k, (counts.get(k) ?? 0) + 1);
      cb(null, { current: counts.get(k) ?? 0, ttl: 60_000 });
    }
    read(key: string, cb: Cb) {
      if (state.down) return cb(new Error("store down"));
      cb(null, { current: counts.get(this.ns + key) ?? 0, ttl: 60_000 });
    }
    decr(key: string, cb: Cb) {
      state.decrCalls++;
      if (state.down) return cb(new Error("store down"));
      const k = this.ns + key;
      counts.set(k, Math.max(0, (counts.get(k) ?? 0) - 1));
      cb(null, { current: counts.get(k) ?? 0, ttl: 60_000 });
    }
    child() {
      state.children++;
      return new Store(`child${state.children}:`);
    }
  }
  return { Store, counts, state };
}

const silent = { warn() {}, info() {}, error() {} };

function call(
  store: RateLimitStoreLike,
  method: "incr" | "read" | "decr",
  key = "k",
): Promise<{ err: Error | null; res?: Res }> {
  return new Promise((resolve) => {
    const fn = store[method];
    if (!fn) throw new Error(`no ${method}`);
    fn.call(store, key, (err, res) => resolve({ err, res }), 60_000, 3);
  });
}

describe("FallbackStore.decr", () => {
  it("forwards to the shared store while it answers", async () => {
    const shared = sharedStore();
    const { Store } = createFallbackStore((p) => new shared.Store(), { log: silent });
    const store = new Store({});
    await call(store, "incr");
    await call(store, "incr");
    const { err, res } = await call(store, "decr");
    expect(err).toBeNull();
    expect(res?.current).toBe(1);
    expect(shared.counts.get("k")).toBe(1);
  });

  it("names `decr` when the wrapped store lacks it", async () => {
    class IncrOnly implements RateLimitStoreLike {
      incr(_k: string, cb: Cb) {
        cb(null, { current: 1, ttl: 1000 });
      }
      child() {
        return new IncrOnly();
      }
    }
    const { Store } = createFallbackStore(() => new IncrOnly(), { log: silent });
    const { err } = await call(new Store({}), "decr");
    expect(err?.message).toMatch(/does not implement a `decr` method/);
  });

  it("memory while degraded: gives back a slot from the per-instance window, floored at zero", async () => {
    const shared = sharedStore();
    shared.state.down = true;
    const { Store } = createFallbackStore(() => new shared.Store(), {
      log: silent,
      retryAfterMs: 60_000,
    });
    const store = new Store({});
    await call(store, "incr");
    await call(store, "incr");
    expect((await call(store, "decr")).res?.current).toBe(1);
    expect((await call(store, "read")).res?.current).toBe(1);
    expect((await call(store, "decr")).res?.current).toBe(0);
    expect((await call(store, "decr")).res?.current).toBe(0);
  });

  it.each(["deny", "allow"] as const)(
    "%s while degraded: a refund is a no-op, never an error",
    async (onOutage) => {
      const shared = sharedStore();
      shared.state.down = true;
      const { Store } = createFallbackStore(() => new shared.Store(), {
        log: silent,
        retryAfterMs: 60_000,
        onOutage,
      });
      const store = new Store({});
      await call(store, "incr");
      const { err, res } = await call(store, "decr");
      expect(err).toBeNull();
      expect(res).toEqual({ current: 0, ttl: 0 });
    },
  );
});

describe("@fastify/rate-limit consume-then-refund over arc's shared store", () => {
  const apps: Array<{ close(): Promise<void> }> = [];
  afterEach(async () => {
    while (apps.length) await apps.pop()?.close();
  });

  it("a successful login gives its slot back; failures still exhaust the limit", async () => {
    const shared = sharedStore();
    const app = await createApp({
      preset: "testing",
      auth: false,
      logger: false,
      rateLimit: { max: 100, timeWindow: "1 minute", store: shared.Store },
      plugins: async (f) => {
        const limiter = f.createRateLimit({ max: 2, timeWindow: "1 minute" });
        f.post<{ Body: { ok: boolean } }>("/login", async (request, reply) => {
          const peek = await limiter(request, { increment: false });
          if (peek.isExceeded) return reply.code(429).send({ limited: true });
          const taken = await limiter(request);
          if (taken.isExceeded) return reply.code(429).send({ limited: true });
          if (request.body.ok) {
            await limiter(request, { refund: true });
            return { ok: true };
          }
          return reply.code(401).send({ ok: false });
        });
      },
    });
    await app.ready();
    apps.push(app);
    const login = (ok: boolean) =>
      app.inject({ method: "POST", url: "/login", payload: { ok } }).then((r) => r.statusCode);

    expect([await login(true), await login(true), await login(true)]).toEqual([200, 200, 200]);
    expect(shared.state.decrCalls).toBe(3);
    expect([await login(false), await login(false), await login(false)]).toEqual([401, 401, 429]);
  });
});
