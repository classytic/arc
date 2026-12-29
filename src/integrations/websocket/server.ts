/**
 * The `ws` server behind the socket routes, and how large a frame it accepts.
 *
 * `ws` collects a whole frame before anyone sees it, and its own limit is 100 MiB, so
 * `maxMessageBytes` alone bounds nothing: a client could make the process hold 100 MiB before it had
 * signed in. The server's `maxPayload` refuses the frame at its header.
 *
 * Test: tests/integrations/websocket/frame-cap.test.ts.
 */

import type { FastifyInstance } from "fastify";

/**
 * Smallest `maxPayload` arc sets: a frame up to this size still gets the "Message too large" answer
 * and keeps its socket, and a host's own socket routes on the same server keep a usable limit.
 */
const MIN_FRAME_CAP_BYTES = 1024 * 1024;
/** What `ws` uses when nobody sets `maxPayload`. */
const WS_DEFAULT_MAX_PAYLOAD = 100 * 1024 * 1024;

interface WsServerLike {
  options: { maxPayload?: number };
}

/** Servers arc created, whose limit is arc's to raise for a later registration. */
const ownServers = new WeakSet<object>();

/** Register `@fastify/websocket` unless the host has, with frames capped at `maxMessageBytes` or 1 MiB. */
export async function ensureWebSocketServer(
  fastify: FastifyInstance,
  maxMessageBytes: number,
): Promise<void> {
  const cap = Math.max(maxMessageBytes, MIN_FRAME_CAP_BYTES);
  const current = () => (fastify as unknown as { websocketServer: WsServerLike }).websocketServer;

  if (fastify.hasDecorator("websocketServer")) {
    const server = current();
    if (ownServers.has(server)) {
      server.options.maxPayload = Math.max(server.options.maxPayload ?? 0, cap);
    } else if (server.options?.maxPayload === WS_DEFAULT_MAX_PAYLOAD) {
      fastify.log.warn(
        "[arc-websocket] @fastify/websocket is registered without `options.maxPayload`: any client, " +
          "signed in or not, can make this process hold a 100 MiB frame before `maxMessageBytes` applies. " +
          `Register it with { options: { maxPayload: ${cap} } }, or let arc register it.`,
      );
    }
    return;
  }

  try {
    const wsPlugin = await import("@fastify/websocket");
    await fastify.register(wsPlugin.default ?? wsPlugin, { options: { maxPayload: cap } });
  } catch {
    throw new Error(
      "[arc-websocket] WebSocket support requires @fastify/websocket.\n" +
        "Install it: npm install @fastify/websocket",
    );
  }
  ownServers.add(current());
}
