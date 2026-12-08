/**
 * The token bucket on a fake clock: burst, sustained rate, exact retry/reset, no edge burst at
 * a window boundary, exact arithmetic at epoch magnitude, the fleet share, and the
 * `@fastify/rate-limit` mapping.
 */
import { describe, expect, it } from "vitest";
import {
  type BucketPolicy,
  type BucketState,
  bucketStep,
  fleetPolicy,
  MemoryBuckets,
  toStoreResult,
} from "../../src/permissions/rateLimitAlgorithm.js";

/** Epoch-sized clock (ms): float error at this magnitude is what the representation avoids. */
const T0 = 1_765_000_000_000;

function bucket(policy: BucketPolicy, start = T0) {
  const clock = { now: start };
  const store = new MemoryBuckets(100, () => clock.now);
  const take = () => store.step("k", policy, "take");
  return { clock, store, take };
}

describe("bucketStep", () => {
  it("admits `burst` back to back, then refuses with Retry = one token's refill", () => {
    const { take } = bucket({ max: 6, windowMs: 60_000, burst: 3 });
    expect([take(), take(), take()].map((s) => [s.allowed, s.remaining])).toEqual([
      [true, 2],
      [true, 1],
      [true, 0],
    ]);
    const refused = take();
    expect(refused.allowed).toBe(false);
    expect(refused.retryMs).toBe(10_000); // 60 s / 6 tokens
  });

  it("refills at max per window: one token per interval, never more than burst", () => {
    const { clock, take } = bucket({ max: 6, windowMs: 60_000, burst: 3 });
    for (let i = 0; i < 3; i++) take();
    clock.now += 9_999;
    expect(take().allowed).toBe(false);
    clock.now += 1;
    expect(take().allowed).toBe(true);
    clock.now += 10 * 60_000; // long idle: full, capped at burst
    expect([take(), take(), take(), take()].map((s) => s.allowed)).toEqual([
      true,
      true,
      true,
      false,
    ]);
  });

  it("has no edge burst: across a fixed-window boundary it admits at most burst + refill", () => {
    // A fixed window of 10/min admits 10 at 59.9 s and 10 more at 60.1 s: 20 in 200 ms.
    const edge = Math.ceil(T0 / 60_000) * 60_000; // a real minute boundary
    const { clock, take } = bucket({ max: 10, windowMs: 60_000 }, edge - 60_000);
    take();
    clock.now = edge - 100;
    let admitted = 0;
    for (let i = 0; i < 20; i++) if (take().allowed) admitted++;
    clock.now = edge + 100;
    for (let i = 0; i < 20; i++) if (take().allowed) admitted++;
    // Full bucket (10) at 59.9 s, then 200 ms of refill at 1 token / 6 s = 0 more.
    expect(admitted).toBe(10);
  });

  it("is exact at epoch magnitude: every burst is admitted whole and never exceeded", () => {
    // GCRA's single epoch-ms TAT drifts here (it adds a non-representable interval per call);
    // the stored level does not. Server clock in integer µs, as Redis TIME gives it.
    const misses: string[] = [];
    for (let max = 1; max <= 3000; max += max < 40 ? 1 : 47)
      for (const windowMs of [1_000, 1_500, 60_000, 86_400_000])
        for (let k = 0; k < 6; k++) {
          const nowUs = (T0 + k * 104_729) * 1000 + k * 731;
          let state: BucketState | undefined;
          let admitted = 0;
          for (let i = 0; i < max + 2; i++) {
            const s = bucketStep(state, nowUs, { max, windowMs }, "take");
            if (!s.allowed) break;
            admitted++;
            state = s.state ?? undefined;
          }
          if (admitted !== max) misses.push(`${max}/${windowMs}ms#${k}: ${admitted}`);
        }
    expect(misses).toEqual([]);
  });

  it("holds the sustained rate exactly over many refills at epoch magnitude", () => {
    // Irregular arrivals faster than the refill: every token is spent as it returns, so the
    // count is burst + whole tokens refilled. A rounded level drifts off this over the run.
    const drift: string[] = [];
    for (const [max, windowMs] of [
      [7, 60_000],
      [3, 1_000],
      [1_000, 1_000],
      [13, 3_600_000],
      [97, 1_500],
    ] as const) {
      const startUs = T0 * 1000 + 123;
      const spacingUs = ((windowMs * 1000) / max) * 0.37;
      let state: BucketState | undefined;
      let admitted = 0;
      let lastUs = startUs;
      for (let i = 0; i < 60 * max; i++) {
        lastUs = startUs + Math.floor(i * spacingUs);
        const s = bucketStep(state, lastUs, { max, windowMs }, "take");
        if (s.allowed) {
          admitted++;
          state = s.state ?? undefined;
        }
      }
      const refilled = Math.floor(((lastUs - startUs) * max) / (windowMs * 1000) + 1e-9);
      if (admitted !== max + refilled)
        drift.push(`${max}/${windowMs}: ${admitted} vs ${max + refilled}`);
    }
    expect(drift).toEqual([]);
  });

  it("reports resetMs = time until full and remaining in whole tokens", () => {
    const { take } = bucket({ max: 4, windowMs: 4_000 });
    const s = take();
    expect(s.remaining).toBe(3);
    expect(s.resetMs).toBe(1_000);
  });

  it("read peeks without spending; refund gives one token back", () => {
    const { store, take } = bucket({ max: 2, windowMs: 2_000 });
    const policy = { max: 2, windowMs: 2_000 };
    take();
    take();
    expect(store.step("k", policy, "read")).toMatchObject({ allowed: true, remaining: 0 });
    expect(store.step("k", policy, "read").remaining).toBe(0);
    expect(store.step("k", policy, "refund").remaining).toBe(1);
    expect(take().allowed).toBe(true);
    expect(take().allowed).toBe(false);
  });

  it("a zero rate refuses and retries after a window", () => {
    const s = bucketStep(undefined, T0 * 1000, { max: 0, windowMs: 5_000 }, "take");
    expect(s).toMatchObject({ allowed: false, retryMs: 5_000 });
  });
});

describe("toStoreResult (the @fastify/rate-limit contract)", () => {
  it("allowed: remaining = max - current, ttl = ms until full", () => {
    const step = bucketStep(undefined, T0 * 1000, { max: 10, windowMs: 10_000, burst: 4 }, "take");
    const res = toStoreResult(step, 10);
    expect(10 - res.current).toBe(3);
    expect(res.current > 10).toBe(false);
    expect(res.ttl).toBe(1_000);
  });

  it("refused: current = max + 1 (exceeded), ttl = ms until one token", () => {
    const policy = { max: 1, windowMs: 3_000 };
    const first = bucketStep(undefined, T0 * 1000, policy, "take");
    const refused = bucketStep(first.state ?? undefined, (T0 + 500) * 1000, policy, "take");
    expect(toStoreResult(refused, 1)).toEqual({ current: 2, ttl: 2_500 });
  });

  it("a burst above max still reports remaining tokens (current goes negative)", () => {
    const step = bucketStep(undefined, T0 * 1000, { max: 2, windowMs: 1_000, burst: 5 }, "take");
    const res = toStoreResult(step, 2);
    expect(Math.max(0, 2 - res.current)).toBe(4);
  });
});

describe("fleetPolicy", () => {
  it("splits capacity and refill rate across the fleet", () => {
    const share = fleetPolicy({ max: 100, windowMs: 60_000, burst: 20 }, 4);
    expect(share).toEqual({ max: 100, windowMs: 240_000, burst: 5 });
    const { take } = bucket(share);
    let admitted = 0;
    for (let i = 0; i < 50; i++) if (take().allowed) admitted++;
    expect(admitted).toBe(5);
  });

  it("one instance (or none declared) keeps the policy", () => {
    const policy = { max: 10, windowMs: 1_000 };
    expect(fleetPolicy(policy, 1)).toBe(policy);
    expect(fleetPolicy(policy, undefined)).toBe(policy);
  });
});

describe("MemoryBuckets", () => {
  it("drops the oldest key at capacity and forgets a bucket once it is full again", () => {
    const clock = { now: T0 };
    const store = new MemoryBuckets(2, () => clock.now);
    const policy = { max: 1, windowMs: 1_000 };
    store.step("a", policy, "take");
    store.step("b", policy, "take");
    store.step("c", policy, "take"); // evicts "a"
    expect(store.step("a", policy, "take").allowed).toBe(true);
    clock.now += 1_000;
    expect(store.step("b", policy, "take").allowed).toBe(true);
  });
});
