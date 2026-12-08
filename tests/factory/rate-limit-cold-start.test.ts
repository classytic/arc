/**
 * A new instance takes its first burst with the shared store already connected: a healthy
 * but cold Redis connection (its first replies slow while it comes up) never flips the
 * instance to per-instance fallback counting, so the fleet-wide `max` holds.
 *
 * A real ioredis client (`lazyConnect`: a fresh instance's first request connects it) talks
 * to a RESP stub that holds every reply on a connection until that connection's first reply
 * has gone out (`COLD_REPLY_MS`, longer than `TIMEOUT_MS`). Budgets are wide so a loaded
 * machine never reads as an outage; the cold reply still outlasts `timeoutMs`. 200 concurrent
 * requests from one key right after listen.
 */
import { Redis } from "ioredis";
import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "../../src/factory/createApp.js";
import { type RespStub, startRespStub } from "../_support/resp-stub.js";

/** A warm call's budget: wide, so contention is never an outage. */
const TIMEOUT_MS = 2_000;
/** The stub's cold first reply: longer than TIMEOUT_MS, inside the warm-up and first-call budgets. */
const COLD_REPLY_MS = 3_000;
const WARMUP_MS = 15_000;
const TEST_TIMEOUT_MS = 60_000;

const cleanups: Array<() => Promise<unknown> | unknown> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()?.();
});

function p95(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)] ?? 0;
}

/** One instance: its own cold ioredis connection to the shared stub, listening on a port. */
async function instance(stub: RespStub) {
  const redis = new Redis(stub.url, { lazyConnect: true, maxRetriesPerRequest: null });
  redis.on("error", () => {});
  cleanups.push(() => redis.disconnect());
  const modes: string[] = [];
  const app = await createApp({
    preset: "testing",
    pluginTimeout: WARMUP_MS + 10_000,
    auth: false,
    logger: false,
    rateLimit: {
      redis,
      max: 50,
      timeWindow: "1 minute",
      storeFallback: {
        timeoutMs: TIMEOUT_MS,
        firstCallTimeoutMs: WARMUP_MS,
        warmupMs: WARMUP_MS,
        onStatus: (s) => modes.push(s.mode),
      },
    },
    plugins: async (f) => {
      f.get("/ping", async () => ({ ok: true }));
    },
  });
  cleanups.push(() => app.close());
  await app.listen({ port: 0, host: "127.0.0.1" });
  const address = app.server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  const burst = (n: number) =>
    Promise.all(
      Array.from({ length: n }, async () => {
        const started = performance.now();
        const res = await fetch(`http://127.0.0.1:${port}/ping`);
        await res.arrayBuffer();
        return { status: res.status, ms: performance.now() - started };
      }),
    );
  return { redis, modes, burst };
}

function summarize(label: string, results: Array<{ status: number; ms: number }>, modes: string[]) {
  const allowed = results.filter((r) => r.status === 200).length;
  const latencyP95 = Math.round(p95(results.map((r) => r.ms)));
  const fallbackReported = modes.includes("fallback");
  process.stdout.write(
    `[rate-limit cold start] ${label}: allowed=${allowed}/${results.length} fallbackReported=${fallbackReported} p95=${latencyP95}ms statuses=${JSON.stringify(modes)}\n`,
  );
  return { allowed, fallbackReported };
}

describe("rate limit on a cold shared store", () => {
  it(
    "200 concurrent requests right after listen: at most max allowed, never fallback",
    async () => {
      const stub = await startRespStub({ firstReplyDelayMs: COLD_REPLY_MS });
      cleanups.push(() => stub.close());
      const cold = await instance(stub);

      const results = await cold.burst(200);
      const { allowed, fallbackReported } = summarize("one instance", results, cold.modes);

      expect(results.every((r) => r.status === 200 || r.status === 429)).toBe(true);
      expect(fallbackReported).toBe(false);
      expect(allowed).toBeLessThanOrEqual(50);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "a cold instance joining a fleet keeps the fleet-wide max",
    async () => {
      const stub = await startRespStub({ firstReplyDelayMs: COLD_REPLY_MS });
      cleanups.push(() => stub.close());
      // A warm instance (its connection long up) has used half the window for this key.
      const warm = await instance(stub);
      await warm.redis.ping();
      for (let i = 0; i < 25; i++) await warm.burst(1);

      const cold = await instance(stub);
      const results = await cold.burst(200);
      const { allowed, fallbackReported } = summarize(
        "fleet, 25 already used",
        results,
        cold.modes,
      );

      expect(fallbackReported).toBe(false);
      expect(25 + allowed).toBeLessThanOrEqual(50);
    },
    TEST_TIMEOUT_MS,
  );
});
