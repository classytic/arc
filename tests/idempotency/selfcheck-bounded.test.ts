/**
 * The boot self-check is time-bounded: a store whose first call never settles does not hold boot past the plugin's
 * budget, and does not refuse it either. Slowness is availability, not a correctness verdict: boot continues with a
 * `idempotency-selfcheck-timeout` warning (the adapter's per-read key checks stay the runtime backstop). Only a proven
 * cross-key read refuses boot.
 */

import { Writable } from "node:stream";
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
  const lines: Array<{ code?: string; msg?: string }> = [];
  const stream = new Writable({
    write(chunk, _enc, done) {
      lines.push(JSON.parse(String(chunk)));
      done();
    },
  });
  const app = Fastify({ logger: { level: "warn", stream }, pluginTimeout });
  const started = Date.now();
  const err = await (async () => {
    await app.register(idempotencyPlugin, { enabled: true, store });
    await app.ready();
  })().then(
    () => undefined,
    (e: unknown) => e as { code?: string; message?: string },
  );
  const elapsed = Date.now() - started;
  await app.close().catch(() => {});
  return { err, elapsed, lines };
}

describe("idempotency boot self-check is bounded", () => {
  for (const method of ["set", "get"] as const) {
    it(`boots with a coded warning when the store's first ${method} never settles`, async () => {
      const { err, elapsed, lines } = await bootWith(hangingOn(method), 4_000);
      expect(err).toBeUndefined();
      expect(elapsed).toBeLessThan(4_000);
      expect(lines.some((l) => l.code === "idempotency-selfcheck-timeout")).toBe(true);
    }, 10_000);
  }

  it("boots a store that answers, without a warning", async () => {
    const { err, lines } = await bootWith(new MemoryIdempotencyStore({ ttlMs: 60_000 }), 4_000);
    expect(err).toBeUndefined();
    expect(lines.some((l) => l.code === "idempotency-selfcheck-timeout")).toBe(false);
  });
});
