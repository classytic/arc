/**
 * `rateLimit.algorithm: 'token-bucket'` through `createApp`: a real ioredis client against the
 * RESP stub (which runs the bucket script on a clock the test moves), the memory store without
 * Redis, the degraded fallback, the resource/groupId limiter, and the boot refusals.
 */
import { Redis } from "ioredis";
import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "../../src/factory/createApp.js";
import { resolveResourceRateLimiter } from "../../src/permissions/resourceRateLimit.js";
import { type RespStub, startRespStub } from "../_support/resp-stub.js";

const MINUTE = 60_000;
/** A real minute boundary, so a fixed window starting at it ends at the next one. */
const EDGE = Math.ceil(1_765_000_000_000 / MINUTE) * MINUTE;

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()?.();
});

type App = Awaited<ReturnType<typeof createApp>>;

async function withStub() {
  const clock = { now: EDGE - MINUTE };
  const stub = await startRespStub({ now: () => clock.now });
  cleanups.push(() => stub.close());
  return { clock, stub };
}

async function boot(rateLimit: Record<string, unknown>, stub?: RespStub): Promise<App> {
  let redis: Redis | undefined;
  if (stub) {
    redis = new Redis(stub.url, { maxRetriesPerRequest: null });
    redis.on("error", () => {});
    const client = redis;
    cleanups.push(() => client.disconnect());
  }
  const app = await createApp({
    preset: "testing",
    auth: false,
    logger: false,
    rateLimit: {
      timeWindow: "1 minute",
      ipCeiling: false,
      ...(redis ? { redis } : {}),
      ...rateLimit,
    },
    plugins: async (f) => {
      f.get("/ping", async () => ({ ok: true }));
      f.get(
        "/otp",
        {
          config: {
            rateLimit: { max: 5, timeWindow: "1 minute", algorithm: "token-bucket", burst: 2 },
          },
        },
        async () => ({ ok: true }),
      );
    },
  });
  cleanups.push(() => app.close());
  await app.ready();
  return app;
}

const hit = (app: App, url = "/ping") => app.inject({ method: "GET", url });

async function admitted(app: App, n: number, url = "/ping"): Promise<number> {
  let ok = 0;
  for (let i = 0; i < n; i++) if ((await hit(app, url)).statusCode === 200) ok++;
  return ok;
}

describe("token bucket on the shared store (RESP stub, server clock)", () => {
  it("admits no edge burst across a window boundary; the fixed window admits 2x", async () => {
    const results: Record<string, number> = {};
    for (const algorithm of ["fixed", "token-bucket"] as const) {
      const { clock, stub } = await withStub();
      const app = await boot({ max: 10, algorithm }, stub);
      expect(await admitted(app, 1)).toBe(1); // opens the fixed window at EDGE - 60 s
      clock.now = EDGE - 100;
      let edge = await admitted(app, 20);
      clock.now = EDGE + 100;
      edge += await admitted(app, 20);
      results[algorithm] = edge;
    }
    // Inside 200 ms: the fixed window gives the rest of one window plus all of the next.
    expect(results).toEqual({ fixed: 19, "token-bucket": 10 });
  });

  it("answers exact headers: remaining tokens, Retry-After = one token's refill", async () => {
    const { clock, stub } = await withStub();
    const app = await boot({ max: 10, algorithm: "token-bucket" }, stub);
    const first = await hit(app);
    expect(first.headers["x-ratelimit-limit"]).toBe("10");
    expect(first.headers["x-ratelimit-remaining"]).toBe("9");
    expect(first.headers["x-ratelimit-reset"]).toBe("6"); // one token back to full: 6 s
    for (let i = 0; i < 9; i++) await hit(app);
    const refused = await hit(app);
    expect(refused.statusCode).toBe(429);
    expect(refused.headers["retry-after"]).toBe("6");
    clock.now += 6_000;
    expect((await hit(app)).statusCode).toBe(200);
  });

  it("keys buckets under their own namespace, and the per-IP ceiling stays a fixed window", async () => {
    const { stub } = await withStub();
    const app = await boot({ max: 10, algorithm: "token-bucket", ipCeiling: 1000 }, stub);
    await hit(app);
    const keys = [...stub.scriptKeys].filter((k) => !k.endsWith("arc:warmup"));
    const ceiling = keys.filter((k) => k.includes("arc-ip-ceiling:"));
    const limit = keys.filter((k) => !k.includes("arc-ip-ceiling:"));
    expect(limit).toHaveLength(1);
    expect(limit[0]?.startsWith("fastify-rate-limit-tb:")).toBe(true);
    expect(ceiling).toHaveLength(1);
    expect(ceiling[0]?.includes("tb:")).toBe(false);
  });

  it("a route opts in with its own burst while the app stays fixed", async () => {
    const { stub } = await withStub();
    const app = await boot({ max: 100 }, stub);
    expect(await admitted(app, 4, "/otp")).toBe(2);
    expect((await hit(app, "/otp")).headers["retry-after"]).toBe("12"); // 60 s / 5
  });
});

describe("token bucket without a shared store", () => {
  it("uses an in-memory bucket of the same shape", async () => {
    const app = await boot({ max: 10, burst: 3, algorithm: "token-bucket" });
    const answers = [];
    for (let i = 0; i < 4; i++) answers.push(await hit(app));
    expect(answers.map((r) => r.statusCode)).toEqual([200, 200, 200, 429]);
    expect(answers[0]?.headers["x-ratelimit-remaining"]).toBe("2");
    expect(answers[3]?.headers["retry-after"]).toBe("6");
  });

  it("the resource limiter and a groupId budget inherit the algorithm and honour burst", async () => {
    const app = await boot({ max: 100 });
    const limiter = resolveResourceRateLimiter(app);
    if (!limiter) throw new Error("no resource limiter");
    const policy = {
      max: 6,
      timeWindow: "1 minute",
      groupId: "sends",
      algorithm: "token-bucket" as const,
      burst: 2,
    };
    const answers = [];
    for (const resource of ["sms", "email", "sms"])
      answers.push(await limiter.consume(resource, policy, { ip: "203.0.113.9" }));
    expect(answers.map((a) => a.allowed)).toEqual([true, true, false]);
    expect(answers[2]?.retryAfterSeconds).toBe(10);
  });
});

describe("token bucket while the shared store is down", () => {
  /** A client whose every command fails: the fallback answers. */
  function downRedis() {
    const client: Record<string, unknown> = {
      defineCommand(name: string) {
        client[name] = (...args: unknown[]) =>
          (args.at(-1) as (err: Error) => void)(new Error("connect ECONNREFUSED"));
      },
    };
    return client;
  }

  it("memory: each instance holds its fleet share of burst and rate", async () => {
    const app = await createApp({
      preset: "testing",
      auth: false,
      logger: false,
      rateLimit: {
        redis: downRedis(),
        max: 12,
        burst: 4,
        algorithm: "token-bucket",
        ipCeiling: false,
        timeWindow: "1 minute",
        storeFallback: { warmupMs: 50, onOutage: "memory", fleetSize: 2 },
      },
      plugins: async (f) => {
        f.get("/ping", async () => ({ ok: true }));
      },
    });
    cleanups.push(() => app.close());
    await app.ready();
    const answers = [];
    for (let i = 0; i < 3; i++) answers.push(await hit(app));
    expect(answers.map((r) => r.statusCode)).toEqual([200, 200, 429]);
    expect(answers[2]?.headers["retry-after"]).toBe("10"); // 2 instances x 5 s per token
  });

  it("deny: 503 with Retry-After, never a silent pass", async () => {
    const app = await createApp({
      preset: "testing",
      auth: false,
      logger: false,
      rateLimit: {
        redis: downRedis(),
        max: 12,
        algorithm: "token-bucket",
        ipCeiling: false,
        timeWindow: "1 minute",
        storeFallback: { warmupMs: 50, onOutage: "deny" },
      },
      plugins: async (f) => {
        f.get("/ping", async () => ({ ok: true }));
      },
    });
    cleanups.push(() => app.close());
    await app.ready();
    const res = await hit(app);
    expect(res.statusCode).toBe(503);
    expect(res.headers["retry-after"]).toBeDefined();
  });
});

describe("token bucket boot refusals", () => {
  class CustomStore {
    incr(_key: string, cb: (err: Error | null, res?: { current: number; ttl: number }) => void) {
      cb(null, { current: 1, ttl: 1000 });
    }
    child() {
      return new CustomStore();
    }
  }

  const refusals: Array<[string, Record<string, unknown>, RegExp]> = [
    ["a custom store", { store: CustomStore }, /cannot be combined with rateLimit\.store/],
    ["continueExceeding", { continueExceeding: true }, /continueExceeding has no meaning/],
    ["exponentialBackoff", { exponentialBackoff: true }, /exponentialBackoff has no meaning/],
    ["ban", { ban: 3 }, /ban cannot be combined/],
    ["a zero burst", { burst: 0 }, /burst must be a positive integer/],
  ];
  it.each(refusals)("refuses token-bucket with %s", async (_name, extra, message) => {
    await expect(
      createApp({
        preset: "testing",
        auth: false,
        logger: false,
        rateLimit: { max: 10, timeWindow: "1 minute", algorithm: "token-bucket", ...extra },
      }),
    ).rejects.toThrow(message);
  });

  it("refuses burst on a fixed window and an unknown algorithm", async () => {
    for (const [extra, message] of [
      [{ burst: 5 }, /burst only applies to algorithm "token-bucket"/],
      [{ algorithm: "sliding" }, /algorithm must be "fixed" or "token-bucket"/],
    ] as const)
      await expect(
        createApp({
          preset: "testing",
          auth: false,
          logger: false,
          rateLimit: { max: 10, timeWindow: "1 minute", ...extra },
        }),
      ).rejects.toThrow(message);
  });

  it("refuses at registration a route that asks for a bucket the custom store cannot give", async () => {
    await expect(
      createApp({
        preset: "testing",
        auth: false,
        logger: false,
        rateLimit: { store: CustomStore, max: 10, timeWindow: "1 minute", storeFallback: false },
        plugins: async (f) => {
          f.get(
            "/otp",
            {
              config: { rateLimit: { max: 1, timeWindow: "1 minute", algorithm: "token-bucket" } },
            },
            async () => ({ ok: true }),
          );
        },
      }),
    ).rejects.toThrow(/needs arc's own store/);
  });
});
