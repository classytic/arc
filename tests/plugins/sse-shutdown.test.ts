/** An open SSE stream never holds up shutdown: streams end before Fastify waits for connections. */

import { type IncomingMessage, request } from "node:http";
import type { AddressInfo } from "node:net";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { eventPlugin } from "../../src/events/eventPlugin.js";
import { createApp } from "../../src/factory/index.js";
import ssePlugin from "../../src/plugins/sse.js";
import { openSseStream } from "../../src/utils/sseStream.js";

const clients: IncomingMessage[] = [];
let app: FastifyInstance | undefined;

afterEach(async () => {
  for (const client of clients.splice(0)) client.destroy();
  await app?.close();
  app = undefined;
});

/** A client that stays connected until the server ends the stream. */
async function hold(server: FastifyInstance, path: string): Promise<{ ended: Promise<void> }> {
  const { port } = server.server.address() as AddressInfo;
  const res = await new Promise<IncomingMessage>((resolve, reject) => {
    request({ port, host: "127.0.0.1", path }, resolve).on("error", reject).end();
  });
  clients.push(res);
  expect(res.statusCode).toBe(200);
  const ended = new Promise<void>((resolve) => res.once("end", resolve));
  res.resume();
  return { ended };
}

const closeWithin = (server: FastifyInstance, ms: number) =>
  Promise.race([
    server.close().then(() => "closed"),
    new Promise((resolve) => setTimeout(resolve, ms, "still waiting for a stream")),
  ]);

describe("shutdown with open SSE streams", () => {
  it("ssePlugin on a bare Fastify app", async () => {
    app = Fastify();
    await app.register(eventPlugin);
    await app.register(ssePlugin, { requireAuth: false });
    await app.listen({ port: 0, host: "127.0.0.1" });
    const { ended } = await hold(app, "/events/stream");
    expect(await closeWithin(app, 2_000)).toBe("closed");
    await ended;
  });

  it("a host route that calls openSseStream inside an encapsulated plugin", async () => {
    app = await createApp({
      logger: false,
      preset: "testing",
      auth: false,
      plugins: async (root) => {
        await root.register(async (child) => {
          child.get("/host-stream", (req, reply) => {
            openSseStream(req, reply).write("connected", "{}");
          });
        });
      },
    });
    await app.listen({ port: 0, host: "127.0.0.1" });
    const { ended } = await hold(app, "/host-stream");
    expect(await closeWithin(app, 2_000)).toBe("closed");
    await ended;
  });

  it("a stream whose handler was still authorizing when shutdown began", async () => {
    let admit = (): void => {};
    const gate = new Promise<void>((resolve) => {
      admit = resolve;
    });
    let arrived = (): void => {};
    const waiting = new Promise<void>((resolve) => {
      arrived = resolve;
    });
    let cleaned = false;
    app = await createApp({
      logger: false,
      preset: "testing",
      auth: false,
      plugins: async (root) => {
        root.get("/slow-stream", async (req, reply) => {
          arrived();
          await gate;
          openSseStream(req, reply).onCleanup(() => {
            cleaned = true;
          });
        });
      },
    });
    await app.listen({ port: 0, host: "127.0.0.1" });
    const held = hold(app, "/slow-stream");
    await waiting;
    const closing = closeWithin(app, 2_000);
    await new Promise((resolve) => setTimeout(resolve, 50));
    admit();
    await held;
    expect(await closing).toBe("closed");
    expect(cleaned).toBe(true);
  });
});
