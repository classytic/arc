/**
 * Which web pages may open a socket. CORS does not cover WebSocket: a browser connects for any page
 * and sends the user's cookies, so the server must check `Origin` itself.
 */
import type { AddressInfo } from "node:net";
import cors from "@fastify/cors";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { createApp } from "../../../src/factory/index.js";
import { eventGatewayPlugin } from "../../../src/integrations/event-gateway.js";
import {
  type WebSocketPluginOptions,
  websocketPlugin,
} from "../../../src/integrations/websocket.js";

const APP = "https://app.example.com";
const EVIL = "https://evil.example.net";

let app: FastifyInstance | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});

const portOf = () => (app as FastifyInstance).server.address() as AddressInfo;

/** `open`, or the HTTP status the upgrade was refused with. */
async function connect(headers: Record<string, string> = {}): Promise<number | "open"> {
  if (!app?.server.listening) await app?.listen({ port: 0, host: "127.0.0.1" });
  const { port } = portOf();
  const socket = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers });
  return new Promise((resolve, reject) => {
    socket.on("open", () => {
      socket.terminate();
      resolve("open");
    });
    socket.on("unexpected-response", (_req, res) => {
      resolve(res.statusCode ?? 0);
      res.destroy();
    });
    socket.on("error", (err) => {
      if (!/closed before|socket hang up/.test(err.message)) reject(err);
    });
  });
}

const withCors = async (
  corsOptions: Parameters<typeof createApp>[0]["cors"],
  options: WebSocketPluginOptions = {},
) => {
  app = await createApp({
    logger: false,
    preset: "testing",
    auth: false,
    cors: corsOptions,
    plugins: async (f) => {
      await f.register(websocketPlugin, { auth: false, ...options });
    },
  });
};

describe("without allowedOrigins", () => {
  it("another site's page is refused before the upgrade, with or without cookies", async () => {
    await withCors(false);
    expect(await connect({ origin: EVIL })).toBe(403);
    expect(await connect({ origin: EVIL, cookie: "sid=1" })).toBe(403);
    expect(await connect({ origin: "null" })).toBe(403);
  });

  it("a client that sends no Origin, and a page on the same host, connect", async () => {
    await withCors(false);
    expect(await connect()).toBe("open");
    const { port } = portOf();
    expect(await connect({ origin: `http://127.0.0.1:${port}`, cookie: "sid=1" })).toBe("open");
    // Same name, other port: another site as far as a browser is concerned.
    expect(await connect({ origin: "http://127.0.0.1:1" })).toBe(403);
  });

  it.each([
    ["a list", [APP]],
    ["a string", APP],
    ["a pattern", /\.example\.com$/],
  ])("origins named in CORS as %s connect, others do not", async (_form, origin) => {
    await withCors({ origin });
    expect(await connect({ origin: APP, cookie: "sid=1" })).toBe("open");
    expect(await connect({ origin: EVIL })).toBe(403);
  });

  it("CORS open to any origin admits a cookie only with credentials", async () => {
    await withCors({ origin: "*" });
    expect(await connect({ origin: EVIL })).toBe("open");
    expect(await connect({ origin: EVIL, cookie: "sid=1" })).toBe(403);
    await app?.close();

    await withCors({ origin: true });
    expect(await connect({ origin: EVIL })).toBe("open");
    expect(await connect({ origin: EVIL, cookie: "sid=1" })).toBe(403);
    await app?.close();

    await withCors({ origin: true, credentials: true });
    expect(await connect({ origin: EVIL, cookie: "sid=1" })).toBe("open");
  });

  it("reads the CORS policy of a host that registered @fastify/cors itself", async () => {
    app = Fastify({ logger: false });
    await app.register(cors, { origin: [APP], credentials: true });
    await app.register(websocketPlugin, { auth: false });
    expect(await connect({ origin: APP, cookie: "sid=1" })).toBe("open");
    expect(await connect({ origin: EVIL, cookie: "sid=1" })).toBe(403);
  });
});

describe("allowedOrigins", () => {
  it("replaces the CORS policy and keeps the same host", async () => {
    await withCors({ origin: [EVIL] }, { allowedOrigins: [`${APP}/`, "capacitor://localhost"] });
    expect(await connect({ origin: APP, cookie: "sid=1" })).toBe("open");
    expect(await connect({ origin: "capacitor://localhost" })).toBe("open");
    expect(await connect({ origin: EVIL })).toBe(403);
    const { port } = portOf();
    expect(await connect({ origin: `http://127.0.0.1:${port}` })).toBe("open");
  });

  it("'*' turns the check off", async () => {
    await withCors(false, { allowedOrigins: "*" });
    expect(await connect({ origin: EVIL, cookie: "sid=1" })).toBe("open");
  });

  it("an entry that is not an origin refuses to boot", async () => {
    await expect(withCors(false, { allowedOrigins: ["app.example.com"] })).rejects.toThrow(
      /"app\.example\.com" is not an origin/,
    );
  });

  it("the event gateway passes its list on", async () => {
    app = Fastify({ logger: false });
    await app.register(eventGatewayPlugin, {
      auth: false,
      sse: false,
      ws: { allowedOrigins: [APP] },
    });
    expect(await connect({ origin: APP })).toBe("open");
    expect(await connect({ origin: EVIL })).toBe(403);
  });
});
