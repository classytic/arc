import type {} from "@fastify/under-pressure";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, expect, it } from "vitest";
import { registerUtilityPlugins } from "../../src/factory/registerSecurity.js";

/** Holds the event loop, as a synchronous boot step or a CPU-bound request does. */
function busy(ms: number): void {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    // spin
  }
}
const idle = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

let app: FastifyInstance | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});

async function bootBusy(): Promise<FastifyInstance> {
  const instance = Fastify({ logger: false });
  await registerUtilityPlugins(instance, {
    preset: "production",
    runtime: "memory",
    sensible: false,
    multipart: false,
    rawBody: false,
    underPressure: { maxEventLoopUtilization: 0.5 },
  });
  instance.get("/ping", async () => ({ ok: true }));
  // Two sample windows of synchronous boot work after the plugin starts measuring.
  for (let i = 0; i < 2; i++) {
    busy(1100);
    await idle(1);
  }
  await instance.ready();
  return instance;
}

it("serves the first request after a CPU-heavy boot, then sheds a saturated loop", async () => {
  app = await bootBusy();
  expect(app.memoryUsage().eventLoopUtilized).toBeGreaterThan(0.5);
  expect((await app.inject("/ping")).statusCode).toBe(200);

  await idle(2200);
  expect((await app.inject("/ping")).statusCode).toBe(200);

  busy(1500);
  await idle(1);
  expect(app.memoryUsage().eventLoopUtilized).toBeGreaterThan(0.5);
  const shed = await app.inject("/ping");
  expect(shed.statusCode).toBe(503);
  expect(shed.headers["retry-after"]).toBe("10");
}, 20_000);
