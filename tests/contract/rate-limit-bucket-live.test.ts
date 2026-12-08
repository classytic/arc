/**
 * The token-bucket Lua against a REAL Redis/Valkey: what the RESP stub can only emulate.
 *
 *   REDIS_URL=redis://127.0.0.1:6379 npx vitest run tests/contract/rate-limit-bucket-live.test.ts
 *
 * Skipped when `REDIS_URL` is unset. Verifies: the script runs (EVALSHA → NOSCRIPT → EVAL) and
 * stamps state with the server's `TIME`; the stored level keeps its fraction; the key's TTL is
 * the time until full, after which the bucket is full again; refusal, Retry-After, read and
 * refund agree with `bucketStep`.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type BucketOp,
  type BucketPolicy,
  type BucketStep,
  bucketStep,
  defineBucketCommand,
  runRedisBucket,
} from "../../src/permissions/rateLimitAlgorithm.js";

try {
  process.loadEnvFile?.(new URL("../../.env", import.meta.url).pathname.replace(/^\//, ""));
} catch {
  /* no .env — rely on the process environment */
}

const REDIS_URL = process.env.REDIS_URL;

describe.skipIf(!REDIS_URL)("token-bucket script against live Redis", () => {
  let redis: import("ioredis").Redis;
  const PREFIX = `arc-test:tb:${process.pid}:`;

  beforeAll(async () => {
    const { default: Redis } = await import("ioredis");
    redis = new Redis(REDIS_URL as string, { lazyConnect: true });
    await redis.connect();
    await redis.script("FLUSH"); // the first call must take the NOSCRIPT → EVAL path
    defineBucketCommand(redis);
  });

  afterAll(async () => {
    const keys: string[] = await redis.keys(`${PREFIX}*`);
    if (keys.length) await redis.del(...keys);
    await redis.quit();
  });

  const run = (key: string, policy: BucketPolicy, op: BucketOp) =>
    new Promise<BucketStep>((resolve, reject) =>
      runRedisBucket(redis, `${PREFIX}${key}`, policy, op, (err, step) =>
        err || !step ? reject(err) : resolve(step),
      ),
    );
  const serverUs = async () => {
    const [s, us] = (await redis.time()) as [string, string];
    return Number(s) * 1_000_000 + Number(us);
  };

  it("admits burst, refuses with Retry-After = one token, stamped with the server clock", async () => {
    const policy = { max: 6, windowMs: 60_000, burst: 3 };
    const before = await serverUs();
    const answers = [];
    for (let i = 0; i < 4; i++) answers.push(await run("burst", policy, "take"));
    const after = await serverUs();
    expect(answers.map((a) => [a.allowed, a.remaining])).toEqual([
      [true, 2],
      [true, 1],
      [true, 0],
      [false, 0],
    ]);
    // One token is 10 s; only the server time that passed between the takes refills it.
    expect(answers[3]?.retryMs).toBeGreaterThanOrEqual(10_000 - (after - before) / 1_000);
    expect(answers[3]?.retryMs).toBeLessThanOrEqual(10_000);
    const stored: string = await redis.get(`${PREFIX}burst`);
    const ts = Number(stored.split(":")[1]);
    expect(ts).toBeGreaterThanOrEqual(before);
    expect(ts).toBeLessThanOrEqual(after);
  });

  it("keeps the level's fraction and sets the TTL to the time until full", async () => {
    const policy = { max: 3, windowMs: 1_000 };
    await run("fraction", policy, "take");
    const step = await run("fraction", policy, "take");
    const [level] = ((await redis.get(`${PREFIX}fraction`)) as string).split(":");
    expect(Number(level)).not.toBe(Math.trunc(Number(level))); // refill since the first take
    const pttl: number = await redis.pttl(`${PREFIX}fraction`);
    expect(pttl).toBeGreaterThan(0);
    expect(pttl).toBeLessThanOrEqual(step.resetMs);
  });

  it("expires back to a full bucket once the TTL runs out", async () => {
    const policy = { max: 2, windowMs: 200 };
    await run("expiry", policy, "take");
    await run("expiry", policy, "take");
    expect((await run("expiry", policy, "take")).allowed).toBe(false);
    const deadline = Date.now() + 5_000;
    while ((await redis.exists(`${PREFIX}expiry`)) === 1 && Date.now() < deadline)
      await new Promise((r) => setTimeout(r, 20));
    expect(await redis.exists(`${PREFIX}expiry`)).toBe(0);
    expect(await run("expiry", policy, "read")).toMatchObject({ allowed: true, remaining: 2 });
  });

  it("read never writes; refund gives one back", async () => {
    const policy = { max: 2, windowMs: 60_000 };
    expect(await run("peek", policy, "read")).toMatchObject({ remaining: 2 });
    expect(await redis.exists(`${PREFIX}peek`)).toBe(0);
    await run("peek", policy, "take");
    const stored = await redis.get(`${PREFIX}peek`);
    expect((await run("peek", policy, "read")).remaining).toBe(1);
    expect(await redis.get(`${PREFIX}peek`)).toBe(stored);
    await run("peek", policy, "take");
    expect((await run("peek", policy, "refund")).remaining).toBe(1);
    expect((await run("peek", policy, "take")).allowed).toBe(true);
    expect((await run("peek", policy, "take")).allowed).toBe(false);
  });

  it("agrees with bucketStep on a stored state", async () => {
    const policy = { max: 10, windowMs: 10_000, burst: 5 };
    const ts = await serverUs();
    await redis.set(`${PREFIX}agree`, `1.5:${ts}`, "PX", 60_000);
    const live = await run("agree", policy, "take");
    const model = bucketStep({ tokens: 1.5, ts }, ts, policy, "take");
    expect(live.allowed).toBe(model.allowed);
    expect(live.remaining).toBe(model.remaining);
    // A few ms of server time passed between SET and the script: refill only shortens reset.
    expect(model.resetMs - live.resetMs).toBeGreaterThanOrEqual(0);
    expect(model.resetMs - live.resetMs).toBeLessThan(100);
  });
});
