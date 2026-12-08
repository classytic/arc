/**
 * The after-response seam: work arc runs after the response (usage counts, idempotency lock
 * release, request.waitUntil) is awaited by toFetchHandler, handed to a platform waitUntil, or
 * awaited on close. Design: designs/serverless-post-response-2026-12.md.
 */
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "../../src/factory/createApp.js";
import { toFetchHandler } from "../../src/factory/edge.js";
import { idempotencyPlugin } from "../../src/idempotency/idempotencyPlugin.js";
import { MemoryIdempotencyStore } from "../../src/idempotency/stores/memory.js";
import type { UsageStore } from "../../src/usage/index.js";
import usagePlugin, { MemoryUsageStore } from "../../src/usage/index.js";

const SLOW_MS = 40;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A usage store whose writes land SLOW_MS after they are asked for. */
function slowUsageStore(): { store: UsageStore; writes: string[] } {
  const inner = new MemoryUsageStore();
  const writes: string[] = [];
  const store: UsageStore = {
    increment: async (bucket, amount) => {
      await sleep(SLOW_MS);
      writes.push(bucket.kind);
      return inner.increment(bucket, amount);
    },
    summary: (actor, period) => inner.summary(actor, period),
  };
  return { store, writes };
}

/** An idempotency store whose unlock completes SLOW_MS later and is recorded. */
class SlowUnlockStore extends MemoryIdempotencyStore {
  readonly unlocked: string[] = [];
  override async unlock(key: string, requestId: string): Promise<void> {
    await sleep(SLOW_MS);
    await super.unlock(key, requestId);
    this.unlocked.push(key);
  }
}

const apps: FastifyInstance[] = [];
afterEach(async () => {
  while (apps.length) await apps.pop()?.close();
});

async function build(
  extra: Record<string, unknown> = {},
  order: string[] = [],
): Promise<{ app: FastifyInstance; writes: string[]; idem: SlowUnlockStore }> {
  const { store, writes } = slowUsageStore();
  const idem = new SlowUnlockStore();
  const app = await createApp({
    preset: "testing",
    logger: false,
    auth: false,
    ...extra,
    plugins: async (fastify: FastifyInstance) => {
      await fastify.register(idempotencyPlugin, { enabled: true, store: idem });
      await fastify.register(usagePlugin, { store });
      // Registered after idempotency: must not wait for its lock release.
      fastify.addHook("onResponse", (_req, _reply, done) => {
        order.push("later-hook");
        done();
      });
      fastify.post("/fail", { preHandler: [fastify.idempotency.middleware] }, async (_req, reply) =>
        reply.code(422).send({ code: "nope" }),
      );
      fastify.get("/task", async (request) => {
        request.waitUntil(sleep(SLOW_MS).then(() => order.push("task")));
        return { ok: true };
      });
    },
  } as Parameters<typeof createApp>[0]);
  apps.push(app);
  return { app, writes, idem };
}

describe("after-response seam", () => {
  it("toFetchHandler (default 'await'): usage count and lock release are done when the Response resolves", async () => {
    const { app, writes, idem } = await build();
    const handler = toFetchHandler(app);
    const res = await handler(
      new Request("http://arc.test/fail", {
        method: "POST",
        headers: { "idempotency-key": "k-await", "content-type": "application/json" },
        body: "{}",
      }),
    );
    expect(res.status).toBe(422);
    expect(writes).toContain("api.requests");
    expect(idem.unlocked).toHaveLength(1);
  });

  it("toFetchHandler with a per-request ctx.waitUntil hands it the work instead of awaiting", async () => {
    const order: string[] = [];
    const { app } = await build({}, order);
    const handed: Promise<unknown>[] = [];
    const res = await toFetchHandler(app)(new Request("http://arc.test/task"), undefined, {
      waitUntil: (p: Promise<unknown>) => handed.push(p),
    });
    expect(res.status).toBe(200);
    expect(handed.length).toBeGreaterThan(0);
    expect(order).not.toContain("task");
    await Promise.all(handed);
    expect(order).toContain("task");
  });

  it("createApp({ waitUntil }) hands each request's settled work to the platform before the handler runs", async () => {
    const order: string[] = [];
    const handed: Promise<unknown>[] = [];
    const { app, writes } = await build(
      { waitUntil: (p: Promise<unknown>) => handed.push(p) },
      order,
    );
    const res = await app.inject({ method: "GET", url: "/task" });
    expect(res.statusCode).toBe(200);
    expect(handed).toHaveLength(1);
    await Promise.all(handed);
    expect(order).toContain("task");
    expect(writes).toContain("api.requests");
  });

  it("on a long-running server, close awaits the tracked work", async () => {
    const order: string[] = [];
    const { app, writes, idem } = await build({}, order);
    await app.inject({ method: "GET", url: "/task" });
    await app.inject({
      method: "POST",
      url: "/fail",
      headers: { "idempotency-key": "k-close" },
      payload: {},
    });
    apps.pop();
    await app.close();
    expect(order).toContain("task");
    expect(writes.filter((k) => k === "api.requests")).toHaveLength(2);
    expect(idem.unlocked).toHaveLength(1);
  });

  it("idempotency's lock release does not hold later onResponse hooks", async () => {
    const order: string[] = [];
    const { app, idem } = await build({}, order);
    await app.inject({
      method: "POST",
      url: "/fail",
      headers: { "idempotency-key": "k-order" },
      payload: {},
    });
    await new Promise((r) => setImmediate(r));
    expect(order).toContain("later-hook");
    expect(idem.unlocked).toHaveLength(0);
  });
});
