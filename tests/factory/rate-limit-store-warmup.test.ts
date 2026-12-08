/**
 * The shared rate-limit store before its first answer: `ready` waits for it (bounded by
 * `warmupMs`, never failing boot), a first call gets `firstCallTimeoutMs` and its timeout is not
 * an outage, and readiness carries the store's mode.
 *
 * Boot cases drive a real ioredis client against the RESP stub; the first-call cases drive
 * `createFallbackStore` directly on fake timers.
 */
import { Redis } from "ioredis";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../../src/factory/createApp.js";
import {
  createFallbackStore,
  type RateLimitStoreLike,
} from "../../src/factory/security/rateLimitStore.js";
import { getRateLimitStoreStatus } from "../../src/permissions/resourceRateLimit.js";
import { waitFor } from "../../src/testing/mocks.js";
import { type RespStub, startRespStub } from "../_support/resp-stub.js";

const cleanups: Array<() => Promise<unknown> | unknown> = [];
afterEach(async () => {
  vi.useRealTimers();
  while (cleanups.length) await cleanups.pop()?.();
});

async function stubbed(options: Parameters<typeof startRespStub>[0] = {}) {
  const stub: RespStub = await startRespStub(options);
  cleanups.push(() => stub.close());
  const redis = new Redis(stub.url, { lazyConnect: true, maxRetriesPerRequest: null });
  redis.on("error", () => {});
  cleanups.push(() => redis.disconnect());
  return { stub, redis };
}

async function boot(redis: unknown, storeFallback: Record<string, unknown> = {}, extra = {}) {
  const lines: string[] = [];
  const statuses: Array<{ mode: string; outages: number }> = [];
  const app = await createApp({
    preset: "testing",
    auth: false,
    logger: { level: "info", stream: { write: (line: string) => void lines.push(line) } } as never,
    rateLimit: {
      redis,
      max: 3,
      timeWindow: "1 minute",
      storeFallback: { ...storeFallback, onStatus: (s) => statuses.push(s) },
    },
    plugins: async (f) => {
      f.get("/ping", async () => ({ ok: true }));
    },
    ...extra,
  });
  cleanups.push(() => app.close());
  const warnings = () => lines.filter((l) => l.includes("rate-limit store unavailable"));
  return { app, statuses, warnings };
}

describe("storeFallback warm-up at boot", () => {
  it("connects and loads the limiter script before ready", async () => {
    const { stub, redis } = await stubbed({ firstReplyDelayMs: 300 });
    const { app, statuses } = await boot(redis);
    await app.ready();
    expect(stub.commands.get("PING")).toBe(1);
    // The incr script ran once at boot (NOSCRIPT → EVAL), so traffic starts on EVALSHA hits.
    expect(stub.commands.get("EVAL")).toBe(1);
    expect(statuses).toEqual([]);
    expect(getRateLimitStoreStatus(app)).toMatchObject({ mode: "shared", outages: 0 });
  });

  it("Redis never answers: the app boots within warmupMs and reports fallback", async () => {
    const { redis } = await stubbed({ silent: true });
    const { app, statuses, warnings } = await boot(redis, { warmupMs: 300 });
    const started = Date.now();
    await app.ready();
    const elapsed = Date.now() - started;
    expect(elapsed).toBeGreaterThanOrEqual(290);
    expect(elapsed).toBeLessThan(2500); // warmupMs plus scheduling slack, never the 10 s pluginTimeout
    expect(statuses.map((s) => s.mode)).toEqual(["fallback"]);
    expect(statuses[0]?.outages).toBe(1);
    expect(warnings()).toHaveLength(1);
    expect(warnings()[0]).toContain("warmupMs (300 ms)");
    // Requests answer at once from the outage policy, still limited.
    const codes = [];
    for (let i = 0; i < 4; i++) codes.push((await app.inject({ url: "/ping" })).statusCode);
    expect(codes).toEqual([200, 200, 200, 429]);
  });

  it("a store that answers after warmupMs closes the outage the warm-up opened", async () => {
    const { redis } = await stubbed({ firstReplyDelayMs: 500 });
    const { app, statuses } = await boot(redis, { warmupMs: 150 });
    await app.ready();
    expect(statuses.map((s) => s.mode)).toEqual(["fallback"]);
    await waitFor(() => statuses.length === 2, { label: "late warm-up answer recovers" });
    expect(statuses.map((s) => s.mode)).toEqual(["fallback", "shared"]);
  });

  it("refuses a warmupMs that Fastify's onReady timeout would cut off", async () => {
    const { redis } = await stubbed();
    await expect(boot(redis, { warmupMs: 4000 }, { pluginTimeout: 3000 })).rejects.toThrow(
      /warmupMs \(4000\) must be below pluginTimeout \(3000\)/,
    );
  });
});

describe("storeFallback first call", () => {
  type Cb = (err: Error | null, res?: { current: number; ttl: number }) => void;

  /** A store whose every call answers after `delayMs` (or fails when `fail` is set). */
  function slowStore(delayMs: number, state = { fail: false }) {
    const store: RateLimitStoreLike = {
      incr(_key: string, cb: Cb) {
        setTimeout(
          () =>
            state.fail ? cb(new Error("ECONNREFUSED")) : cb(null, { current: 1, ttl: 60_000 }),
          delayMs,
        );
      },
      child: () => store,
    };
    return store;
  }

  function wrap(primary: RateLimitStoreLike, options: Record<string, unknown> = {}) {
    const statuses: Array<{ mode: string; outages: number }> = [];
    const log = { warn: vi.fn(), info: vi.fn(), error: vi.fn() };
    const runtime = createFallbackStore(() => primary, {
      timeoutMs: 250,
      log,
      now: () => Date.now(),
      onStatus: (s) => statuses.push(s),
      ...options,
    });
    const store = new runtime.Store({});
    const incr = () => {
      let result: { current: number; ttl: number } | undefined;
      store.incr(
        "k",
        (_err, res) => {
          result = res;
        },
        60_000,
        3,
      );
      return () => result;
    };
    return { runtime, statuses, incr, log };
  }

  it("waits firstCallTimeoutMs, not timeoutMs, until the store has answered once", async () => {
    vi.useFakeTimers();
    const { statuses, incr } = wrap(slowStore(1000));
    const first = incr();
    await vi.advanceTimersByTimeAsync(300);
    expect(first()).toBeUndefined(); // past timeoutMs (250), still waiting on the store
    await vi.advanceTimersByTimeAsync(700);
    expect(first()).toEqual({ current: 1, ttl: 60_000 }); // the shared answer
    expect(statuses).toEqual([]);
  });

  it("a first-call timeout falls back without counting an outage", async () => {
    vi.useFakeTimers();
    const { statuses, incr, runtime, log } = wrap(slowStore(10_000));
    const first = incr();
    await vi.advanceTimersByTimeAsync(2000);
    expect(first()).toEqual({ current: 1, ttl: 60_000 }); // memory window
    expect(statuses).toEqual([expect.objectContaining({ mode: "fallback", outages: 0 })]);
    expect(runtime.status().outages).toBe(0);
    expect(log.warn).toHaveBeenCalledTimes(1);
    expect(log.warn.mock.calls[0]?.[0]).toMatchObject({ firstCall: true });
  });

  it("after the first answer, a timeoutMs timeout is an outage, as before", async () => {
    vi.useFakeTimers();
    let delay = 10;
    const store: RateLimitStoreLike = {
      incr(_key: string, cb: Cb) {
        setTimeout(() => cb(null, { current: 1, ttl: 60_000 }), delay);
      },
      child: () => store,
    };
    const { statuses, incr } = wrap(store);
    incr();
    await vi.advanceTimersByTimeAsync(10);
    delay = 1000;
    const second = incr();
    await vi.advanceTimersByTimeAsync(250);
    expect(second()).toEqual({ current: 1, ttl: 60_000 }); // memory, cut off at timeoutMs
    expect(statuses).toEqual([expect.objectContaining({ mode: "fallback", outages: 1 })]);
  });

  it("a first-call ERROR is an outage (only a slow first answer is forgiven)", async () => {
    vi.useFakeTimers();
    const { statuses, incr } = wrap(slowStore(5, { fail: true }));
    incr();
    await vi.advanceTimersByTimeAsync(5);
    expect(statuses).toEqual([expect.objectContaining({ mode: "fallback", outages: 1 })]);
  });

  it("refuses a non-positive firstCallTimeoutMs or warmupMs", () => {
    const store = slowStore(1);
    expect(() => wrap(store, { firstCallTimeoutMs: 0 })).toThrow(/firstCallTimeoutMs/);
    expect(() => wrap(store, { warmupMs: -1 })).toThrow(/warmupMs/);
  });
});

describe("rate-limit store mode on readiness", () => {
  it("/ready carries { mode, since, outages } and stays ready while degraded", async () => {
    const { redis } = await stubbed({ silent: true });
    const { app } = await boot(redis, { warmupMs: 100 });
    const res = await app.inject({ url: "/_health/ready" });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.status).toBe("ready");
    expect(body.rateLimit).toEqual({ mode: "fallback", since: expect.any(String), outages: 1 });
    expect(Number.isNaN(Date.parse(body.rateLimit.since))).toBe(false);
  });

  it("no shared store: no rateLimit field, and the helper answers undefined", async () => {
    const app = await createApp({
      preset: "testing",
      auth: false,
      logger: false,
      rateLimit: { max: 3, timeWindow: "1 minute" },
    });
    cleanups.push(() => app.close());
    const body = (await app.inject({ url: "/_health/ready" })).json();
    expect(body).not.toHaveProperty("rateLimit");
    expect(getRateLimitStoreStatus(app)).toBeUndefined();
  });
});
