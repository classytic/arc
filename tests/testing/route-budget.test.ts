/**
 * `measureRoute` / `assertRouteBudget`: CPU and counted operations per request, measured over
 * sequential injects; a route over budget fails with every breach named; a counter the budget names
 * must be given; a non-2xx answer fails the measurement instead of measuring an error path.
 * Found by the IMS lab S1 root-cause run (2026-12-12).
 */

import { ARC_ERROR_CODES as C } from "@classytic/repo-core/errors";
import Fastify from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { assertRouteBudget, measureRoute } from "../../src/testing/index.js";

describe("route budgets", () => {
  const app = Fastify();
  let dbCalls = 0;
  const burn = (ms: number) => {
    const end = performance.now() + ms;
    let x = 0;
    while (performance.now() < end) x++;
    return x;
  };

  beforeAll(async () => {
    app.get("/cheap", async () => {
      dbCalls += 1;
      return { ok: true };
    });
    app.get("/costly", async () => {
      dbCalls += 3; // e.g. a find, a count and a fan-out read per request
      burn(4);
      return { ok: true };
    });
    app.get("/broken", async (_req, reply) => reply.code(500).send({ code: "boom" }));
    await app.ready();
  });
  afterAll(() => app.close());

  it("reports CPU, wall time and counters per request", async () => {
    const m = await measureRoute(
      app,
      { method: "GET", url: "/costly" },
      {
        iterations: 20,
        warmup: 2,
        counters: { dbCalls: () => dbCalls },
      },
    );
    expect(m.iterations).toBe(20);
    expect(m.perRequest.dbCalls).toBe(3);
    expect(m.cpuMsPerRequest).toBeGreaterThanOrEqual(3);
    expect(m.wallMsP95).toBeGreaterThanOrEqual(m.wallMsMean * 0.5);
  });

  it("passes a route within budget and fails one over it, naming every breach", async () => {
    await assertRouteBudget(
      app,
      { method: "GET", url: "/cheap" },
      { cpuMsPerRequest: 50, perRequest: { dbCalls: 1 } },
      {
        iterations: 10,
        counters: { dbCalls: () => dbCalls },
      },
    );
    const err = await assertRouteBudget(
      app,
      { method: "GET", url: "/costly" },
      { cpuMsPerRequest: 1, perRequest: { dbCalls: 1 } },
      { iterations: 10, counters: { dbCalls: () => dbCalls } },
    ).catch(
      (e: unknown) =>
        e as Error & { code?: string; measurement?: { perRequest: Record<string, number> } },
    );
    expect(err).toBeInstanceOf(Error);
    expect(err?.code).toBe(C.INTERNAL_ERROR);
    expect(err?.message).toMatch(/CPU .* ms per request > budget 1/);
    expect(err?.message).toMatch(/dbCalls 3 per request > budget 1/);
    expect(err?.measurement?.perRequest.dbCalls).toBe(3);
  });

  it("refuses a zero iteration measurement with a catalogued code", async () => {
    const failed = measureRoute(app, { method: "GET", url: "/cheap" }, { iterations: 0 });
    await expect(failed).rejects.toThrow(/iterations must be at least 1/);
    await expect(failed).rejects.toMatchObject({ code: C.BAD_REQUEST });
  });

  it("refuses a budget on a counter it was not given", async () => {
    const failed = assertRouteBudget(
      app,
      { method: "GET", url: "/cheap" },
      { perRequest: { redis: 2 } },
      { iterations: 1 },
    );
    await expect(failed).rejects.toThrow(/counter 'redis'/);
    await expect(failed).rejects.toMatchObject({ code: C.BAD_REQUEST });
  });

  it("fails the measurement when a request answers outside expectStatus", async () => {
    const failed = measureRoute(
      app,
      { method: "GET", url: "/broken" },
      { iterations: 1, warmup: 0 },
    );
    await expect(failed).rejects.toThrow(/answered 500/);
    await expect(failed).rejects.toMatchObject({ code: C.INTERNAL_ERROR });
    const m = await measureRoute(
      app,
      { method: "GET", url: "/broken" },
      { iterations: 2, warmup: 0, expectStatus: 500 },
    );
    expect(m.iterations).toBe(2);
  });
});
