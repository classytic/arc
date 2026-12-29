/** A frame too large to be a message is refused at its header, before or after sign-in. */
import type { AddressInfo } from "node:net";
import fastifyWebsocket from "@fastify/websocket";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, expect, it, vi } from "vitest";
import WebSocket from "ws";
import {
  type WebSocketPluginOptions,
  websocketPlugin,
} from "../../../src/integrations/websocket.js";

const MiB = 1024 * 1024;
let app: FastifyInstance | undefined;
const sockets: WebSocket[] = [];
afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.terminate();
  await app?.close();
  app = undefined;
});

const cap = () =>
  (app as unknown as { websocketServer: WebSocket.Server }).websocketServer.options.maxPayload;

async function open(options: WebSocketPluginOptions) {
  app = Fastify({ logger: false });
  await app.register(websocketPlugin, options);
  const assembled: number[] = [];
  (app as unknown as { websocketServer: WebSocket.Server }).websocketServer.on(
    "connection",
    (socket) => {
      socket.on("message", (data) => assembled.push((data as Buffer).length));
    },
  );
  await app.listen({ port: 0, host: "127.0.0.1" });
  const socket = new WebSocket(`ws://127.0.0.1:${(app.server.address() as AddressInfo).port}/ws`);
  sockets.push(socket);
  const seen = { text: "", closed: false };
  socket.on("message", (data) => (seen.text += String(data)));
  socket.on("close", () => (seen.closed = true));
  socket.on("error", () => {});
  await new Promise((resolve) => socket.once("open", resolve));
  return { socket, seen, assembled };
}

it("closes on a frame over the cap while the client is still signing in", async () => {
  const { socket, seen, assembled } = await open({
    auth: true,
    authenticate: () => new Promise(() => {}),
  });
  socket.send(Buffer.alloc(8 * MiB));
  await vi.waitFor(() => expect(seen.closed).toBe(true));
  expect(assembled).toEqual([]);
});

it("a message over maxMessageBytes but under the cap is answered and the socket stays", async () => {
  const { socket, seen } = await open({ auth: false });
  socket.send("x".repeat(64 * 1024));
  await vi.waitFor(() => expect(seen.text).toContain("Message too large"));
  expect(seen.closed).toBe(false);
});

it("follows a larger maxMessageBytes, also from a second registration", async () => {
  app = Fastify({ logger: false });
  await app.register(websocketPlugin, { auth: false });
  expect(cap()).toBe(MiB);
  await app.register(websocketPlugin, { auth: false, path: "/files", maxMessageBytes: 4 * MiB });
  expect(cap()).toBe(4 * MiB);
});

it("leaves a server the host registered alone, and warns when it has no limit", async () => {
  app = Fastify({ logger: false });
  const warn = vi.spyOn(app.log, "warn");
  await app.register(fastifyWebsocket);
  await app.register(websocketPlugin, { auth: false });
  expect(cap()).toBe(100 * MiB);
  expect(warn).toHaveBeenCalledWith(expect.stringContaining("options.maxPayload"));
  await app.close();

  app = Fastify({ logger: false });
  const quiet = vi.spyOn(app.log, "warn");
  await app.register(fastifyWebsocket, { options: { maxPayload: 2 * MiB } });
  await app.register(websocketPlugin, { auth: false });
  expect(cap()).toBe(2 * MiB);
  expect(quiet).not.toHaveBeenCalled();
});
