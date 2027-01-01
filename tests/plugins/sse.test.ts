/**
 * SSE Plugin Tests
 *
 * Tests Server-Sent Events endpoint registration, response headers,
 * event streaming, and connection lifecycle.
 *
 * Note: SSE endpoints use reply.raw (raw Node streams) which bypass
 * Fastify's inject(). Tests use real HTTP connections with AbortController.
 */

import http from "node:http";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { MemoryEventTransport } from "../../src/events/EventTransport.js";
import { eventPlugin } from "../../src/events/eventPlugin.js";
import ssePlugin from "../../src/plugins/sse.js";
import { waitFor } from "../../src/testing/mocks.js";

// ============================================================================
// Helper: fetch SSE endpoint with timeout
// ============================================================================

/**
 * Read an SSE stream.
 *
 * `until` is the important parameter: with it the read ends as soon as the body
 * contains what the test is asserting, so `timeoutMs` becomes a CEILING rather
 * than the duration every run pays. Without it a test is really asserting "the
 * frame arrived inside N ms", which fails whenever the pool is busy — the same
 * flake as `sleep(n)` + assert.
 */
function fetchSSE(
  url: string,
  timeoutMs = 500,
  until?: (body: string) => boolean,
): Promise<{
  statusCode: number;
  headers: Record<string, string>;
  body: string;
}> {
  return new Promise((resolve, reject) => {
    const req = http.get(url, (res) => {
      let body = "";
      const timer = setTimeout(() => {
        res.destroy();
        resolve({
          statusCode: res.statusCode!,
          headers: res.headers as Record<string, string>,
          body,
        });
      }, timeoutMs);

      res.on("data", (chunk) => {
        body += chunk.toString();
        if (until?.(body)) {
          clearTimeout(timer);
          res.destroy();
          resolve({
            statusCode: res.statusCode!,
            headers: res.headers as Record<string, string>,
            body,
          });
        }
      });
      res.on("end", () => {
        clearTimeout(timer);
        resolve({
          statusCode: res.statusCode!,
          headers: res.headers as Record<string, string>,
          body,
        });
      });
      res.on("error", (err) => {
        clearTimeout(timer);
        // fastify 5.9 force-closes active connections on `close()`, so a
        // server shutdown mid-stream surfaces here as `aborted`/ECONNRESET
        // instead of a graceful `end`. The response (status + headers)
        // already arrived — treat the drop as a normal stream end so the
        // "cleans up on server close" test asserts server behavior, not
        // the client's socket-teardown flavor.
        const code = (err as NodeJS.ErrnoException).code;
        if (code === "ECONNRESET" || err.message === "aborted") {
          resolve({
            statusCode: res.statusCode ?? 0,
            headers: res.headers as Record<string, string>,
            body,
          });
          return;
        }
        reject(err);
      });
    });
    req.on("error", reject);
  });
}

// ============================================================================
// Tests
// ============================================================================

describe("SSE Plugin", () => {
  let app: FastifyInstance;

  afterEach(async () => {
    if (app) {
      try {
        await app.close();
      } catch {}
    }
  });

  // --------------------------------------------------------------------------
  // Registration
  // --------------------------------------------------------------------------

  describe("registration", () => {
    it("throws when events plugin is not registered (hard dependency)", async () => {
      app = Fastify({ logger: false });
      // Do NOT register eventPlugin — SSE declares arc-events as a dependency
      // Fastify checks dependencies during boot, so the error surfaces from ready()
      let threw = false;
      try {
        await app.register(ssePlugin, { requireAuth: false });
        await app.ready();
      } catch (err: any) {
        threw = true;
        expect(err.message).toMatch(/arc-events/);
      }
      expect(threw).toBe(true);
    });
  });

  // --------------------------------------------------------------------------
  // SSE response headers + streaming
  // --------------------------------------------------------------------------

  describe("response headers and streaming", () => {
    it("returns correct SSE headers at default path", async () => {
      app = Fastify({ logger: false });
      await app.register(eventPlugin);
      await app.register(ssePlugin, { requireAuth: false, heartbeat: 100 });
      await app.listen({ port: 0, host: "127.0.0.1" });

      const address = app.server.address() as { port: number };
      const result = await fetchSSE(`http://127.0.0.1:${address.port}/events/stream`, 300);

      expect(result.statusCode).toBe(200);
      expect(result.headers["content-type"]).toBe("text/event-stream");
      // A compressing proxy in front holds events back without `no-transform`.
      expect(result.headers["cache-control"]).toBe("no-cache, no-transform");
      expect(result.headers.connection).toBe("keep-alive");
    });

    it("registers at custom path", async () => {
      app = Fastify({ logger: false });
      await app.register(eventPlugin);
      await app.register(ssePlugin, { path: "/api/events", requireAuth: false, heartbeat: 100 });
      await app.listen({ port: 0, host: "127.0.0.1" });

      const address = app.server.address() as { port: number };
      const result = await fetchSSE(`http://127.0.0.1:${address.port}/api/events`, 300);

      expect(result.statusCode).toBe(200);
      expect(result.headers["content-type"]).toBe("text/event-stream");
    });

    it("sends heartbeat comments", async () => {
      app = Fastify({ logger: false });
      await app.register(eventPlugin);
      await app.register(ssePlugin, { requireAuth: false, heartbeat: 50 });
      await app.listen({ port: 0, host: "127.0.0.1" });

      const address = app.server.address() as { port: number };
      // Ends on the first heartbeat; the 3s ceiling only matters if none ever
      // arrives, which is the actual failure worth reporting.
      const result = await fetchSSE(
        `http://127.0.0.1:${address.port}/events/stream`,
        3000,
        (body) => body.includes(": heartbeat"),
      );

      expect(result.body).toContain(": heartbeat");
    });

    it("streams published domain events", async () => {
      app = Fastify({ logger: false });
      await app.register(eventPlugin);
      await app.register(ssePlugin, { requireAuth: false, heartbeat: 60000 });
      await app.listen({ port: 0, host: "127.0.0.1" });

      const address = app.server.address() as { port: number };

      // Start SSE connection, then publish an event after a short delay
      const ssePromise = fetchSSE(`http://127.0.0.1:${address.port}/events/stream`, 500);

      // Wait a bit for the SSE connection to establish, then publish
      await new Promise((r) => setTimeout(r, 100));
      await app.events.publish("order.created", { orderId: "123" });

      const result = await ssePromise;

      expect(result.statusCode).toBe(200);
      expect(result.body).toContain("event: order.created");
      expect(result.body).toContain('"orderId":"123"');
    });
  });

  // --------------------------------------------------------------------------
  // Graceful cleanup
  // --------------------------------------------------------------------------

  describe("cleanup", () => {
    it("cleans up on server close without errors", async () => {
      app = Fastify({ logger: false });
      await app.register(eventPlugin);
      await app.register(ssePlugin, { requireAuth: false, heartbeat: 100 });
      await app.listen({ port: 0, host: "127.0.0.1" });

      const address = app.server.address() as { port: number };

      // Start a connection
      const ssePromise = fetchSSE(`http://127.0.0.1:${address.port}/events/stream`, 5000);

      // Wait for it to connect, then close the server
      await new Promise((r) => setTimeout(r, 100));
      await app.close();

      // The fetch should resolve (connection drops)
      const result = await ssePromise;
      expect(result.statusCode).toBe(200);
    });

    it("a disconnect while subscribing leaves no live subscription (many cycles)", async () => {
      // Slow subscribe: the response head is flushed before it resolves, so the
      // client can hang up mid-subscribe — the window that orphaned handlers.
      let live = 0;
      let settled = 0;
      class CountingTransport extends MemoryEventTransport {
        override async subscribe(
          pattern: string,
          handler: Parameters<MemoryEventTransport["subscribe"]>[1],
        ) {
          await new Promise((r) => setTimeout(r, 20));
          const unsub = await super.subscribe(pattern, handler);
          live++;
          settled++;
          let done = false;
          return () => {
            if (done) return;
            done = true;
            live--;
            unsub();
          };
        }
      }
      app = Fastify({ logger: false });
      await app.register(eventPlugin, { transport: new CountingTransport() });
      await app.register(ssePlugin, {
        requireAuth: false,
        heartbeat: 60000,
        patterns: ["a.*", "b.*"],
      });
      await app.listen({ port: 0, host: "127.0.0.1" });
      const { port } = app.server.address() as { port: number };

      const cycles = 50;
      await Promise.all(
        Array.from(
          { length: cycles },
          () =>
            new Promise<void>((resolve) => {
              const req = http.get(`http://127.0.0.1:${port}/events/stream`, () => {
                req.destroy();
                resolve();
              });
              req.on("error", () => resolve());
            }),
        ),
      );
      // Every connection reached at least its first subscribe; wait until all settled.
      await waitFor(() => settled >= cycles && live === 0 && app.sseStats().connections === 0, {
        timeout: 10_000,
        label: "every mid-subscribe disconnect unsubscribed",
      });
      expect(live).toBe(0);
    });
  });
});
