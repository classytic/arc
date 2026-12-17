/**
 * A refused request never reaches its handler, even when the client hangs up
 * while the refusal is still in an async send hook.
 *
 * Arc's gates refuse with `return reply` from an async hook. Up to Fastify 5.12.8
 * that await was fulfilled by the disconnect, and the protected handler ran after
 * its 401/403. Fixed in Fastify 5.12.9, which is why it is arc's peer floor.
 */

import { type AddressInfo, connect } from "node:net";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { defineResource } from "../../src/core/defineResource.js";
import { buildCrudPermissionMw } from "../../src/core/middlewares/permissions.js";
import { createApp } from "../../src/factory/createApp.js";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Hangs up once the refusal has entered `onSend`, then lets `onSend` finish. */
async function hangUpDuringRefusal(app: FastifyInstance, path: string, sending: () => boolean) {
  await app.listen({ port: 0, host: "127.0.0.1" });
  const socket = connect((app.server.address() as AddressInfo).port, "127.0.0.1");
  socket.on("error", () => {});
  socket.write(
    `POST ${path} HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: 2\r\n\r\n{}`,
  );
  await vi.waitFor(() => expect(sending()).toBe(true));
  socket.destroy();
  await sleep(400);
}

describe("client disconnects while a refusal is being sent", () => {
  let app: FastifyInstance | undefined;
  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  it("the permission gate keeps the handler from running", async () => {
    const handler = vi.fn(async () => ({}));
    let sending = false;
    app = Fastify();
    app.addHook("onSend", async () => {
      sending = true;
      await sleep(150);
    });
    app.post(
      "/x",
      { preHandler: buildCrudPermissionMw(() => false, "x", "create") as never },
      handler,
    );

    await hangUpDuringRefusal(app, "/x", () => sending);
    expect(handler).not.toHaveBeenCalled();
  });

  it("a denied resource route in createApp keeps the handler from running", async () => {
    const handler = vi.fn(async () => ({ ok: true }));
    let sending = false;
    const secret = defineResource({
      name: "secret",
      disableDefaultRoutes: true,
      routes: [
        {
          method: "POST",
          path: "/wipe",
          summary: "wipe",
          permissions: () => false,
          rawHandler: handler,
        },
      ],
    });
    app = await createApp({
      preset: "testing",
      auth: false,
      logger: false,
      resources: [secret],
      plugins: async (fastify) => {
        fastify.addHook("onSend", async () => {
          sending = true;
          await sleep(150);
        });
      },
    });

    const normal = await app.inject({ method: "POST", url: "/secrets/wipe", payload: {} });
    expect([401, 403]).toContain(normal.statusCode);
    sending = false;

    await hangUpDuringRefusal(app, "/secrets/wipe", () => sending);
    expect(handler).not.toHaveBeenCalled();
  });
});
