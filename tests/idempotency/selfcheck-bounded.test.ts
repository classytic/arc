/**
 * The boot self-check is time-bounded: a store whose first call never settles refuses boot with
 * `idempotency-selfcheck-timeout` inside the plugin's budget, never as avvio's plugin timeout.
 */

import Fastify from "fastify";
import { describe, expect, it } from "vitest";
import idempotencyPlugin from "../../src/idempotency/idempotencyPlugin.js";
import type { IdempotencyStore } from "../../src/idempotency/stores/interface.js";
import { MemoryIdempotencyStore } from "../../src/idempotency/stores/memory.js";

/** A real store whose every call to `method` returns a promise that never settles. */
function hangingOn(method: "set" | "get"): IdempotencyStore {
  const inner = new MemoryIdempotencyStore({ ttlMs: 60_000 });
  return new Proxy(inner, {
    get(target, prop, receiver) {
      if (prop === method) return () => new Promise(() => {});
      if (prop === "deleteByPrefix") return () => new Promise(() => {});
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

async function bootWith(store: IdempotencyStore, pluginTimeout: number) {
  const app = Fastify({ logger: false, pluginTimeout });
  const started = Date.now();
  // `await register` already runs the plugin, so a refusal rejects there.
  const err = await (async () => {
    await app.register(idempotencyPlugin, { enabled: true, store });
    await app.ready();
  })().then(
    () => undefined,
    (e: unknown) => e as { code?: string; message?: string },
  );
  await app.close().catch(() => {});
  return { err, elapsed: Date.now() - started };
}

describe("idempotency boot self-check is bounded", () => {
  for (const method of ["set", "get"] as const) {
    it(`refuses with a coded error when the store's first ${method} never settles`, async () => {
      const { err, elapsed } = await bootWith(hangingOn(method), 4_000);
      expect(err?.code).toBe("idempotency-selfcheck-timeout");
      expect(err?.message).toMatch(/fix:/);
      expect(elapsed).toBeLessThan(4_000);
    }, 10_000);
  }

  it("boots a store that answers", async () => {
    const { err } = await bootWith(new MemoryIdempotencyStore({ ttlMs: 60_000 }), 4_000);
    expect(err).toBeUndefined();
  });
});
