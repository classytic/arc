/**
 * `openSseStream` over real sockets: the stream follows the RESPONSE, not the request (a request emits
 * `close` once its body has been read, which cut every stream opened on a POST), and text with line
 * breaks stays inside its own event.
 */
import http from "node:http";
import type { AddressInfo, Socket } from "node:net";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openSseStream, type SseStream, type SseStreamOptions } from "../../src/utils/sseStream.js";

/** The comment every stream starts with. */
const OPENED = ": open\n\n";

let app: FastifyInstance | undefined;
const clients: http.IncomingMessage[] = [];
afterEach(async () => {
  for (const client of clients.splice(0)) client.destroy();
  await app?.close();
  app = undefined;
});

/** A POST route that opens a stream after its body was parsed; `onOpen` runs inside the handler. */
async function serve(onOpen: (stream: SseStream) => void, options?: SseStreamOptions) {
  app = Fastify({ logger: false });
  app.post("/stream", async (request, reply) => {
    onOpen(openSseStream(request, reply, options));
  });
  await app.listen({ port: 0, host: "127.0.0.1" });
  return (app.server.address() as AddressInfo).port;
}

async function post(port: number, opts: { paused?: boolean } = {}) {
  const res = await new Promise<http.IncomingMessage>((resolve, reject) => {
    http
      .request(
        {
          port,
          host: "127.0.0.1",
          path: "/stream",
          method: "POST",
          headers: { "content-type": "application/json" },
        },
        resolve,
      )
      .on("error", reject)
      .end('{"ask":1}');
  });
  clients.push(res);
  const seen = { text: "", ended: false };
  res.on("error", () => {});
  res.on("close", () => (seen.ended = true));
  if (opts.paused) res.pause();
  else res.on("data", (chunk: Buffer) => (seen.text += chunk.toString()));
  return { res, seen };
}

describe("openSseStream on a POST route", () => {
  it("sends a first byte at connect: a proxy may hold the headers until it sees one", async () => {
    const port = await serve(() => {}, { heartbeatMs: 60_000 });
    const { seen } = await post(port);
    await vi.waitFor(() => expect(seen.text).toBe(OPENED), { timeout: 2_000 });
  });

  it("keeps delivering after the body has been read", async () => {
    let stream: SseStream | undefined;
    const port = await serve((s) => {
      stream = s;
      s.write("first", "1");
    });
    const { seen } = await post(port);
    await vi.waitFor(() => expect(seen.text).toContain("event: first"));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(stream?.write("second", "2")).toBe(true);
    await vi.waitFor(() => expect(seen.text).toContain("event: second"));
    expect(seen.ended).toBe(false);
  });

  it("runs the cleanups when the client leaves", async () => {
    const cleanup = vi.fn();
    const port = await serve((s) => s.onCleanup(cleanup));
    const { res } = await post(port);
    expect(cleanup).not.toHaveBeenCalled();
    res.destroy();
    await vi.waitFor(() => expect(cleanup).toHaveBeenCalledTimes(1));
  });

  it("drops the connection of a client that stops reading", async () => {
    // The socket itself: destroying a request whose body was read leaves it open.
    let socket: Socket | undefined;
    const cleanup = vi.fn();
    const port = await serve(
      (s) => {
        s.onCleanup(cleanup);
        const frame = "x".repeat(256 * 1024);
        const timer = setInterval(() => {
          for (let i = 0; i < 20; i++) if (!s.write("chunk", frame)) return clearInterval(timer);
        }, 5);
      },
      { drainTimeoutMs: 60_000 },
    );
    app?.server.on("connection", (s) => (socket = s));
    await post(port, { paused: true });
    await vi.waitFor(() => expect(cleanup).toHaveBeenCalledTimes(1), 10_000);
    expect(socket?.destroyed).toBe(true);
  });

  it("closes at once for a client that left before the handler reached it", async () => {
    app = Fastify({ logger: false });
    const cleanup = vi.fn();
    let arrived = false;
    app.post("/stream", async (request, reply) => {
      arrived = true;
      await vi.waitFor(() => expect(reply.raw.destroyed).toBe(true));
      openSseStream(request, reply).onCleanup(cleanup);
    });
    await app.listen({ port: 0, host: "127.0.0.1" });
    const req = http.request({
      port: (app.server.address() as AddressInfo).port,
      host: "127.0.0.1",
      path: "/stream",
      method: "POST",
      headers: { "content-type": "application/json" },
    });
    req.on("error", () => {});
    req.end("{}");
    await vi.waitFor(() => expect(arrived).toBe(true));
    req.destroy();
    await vi.waitFor(() => expect(cleanup).toHaveBeenCalledTimes(1));
  });
});

describe("line breaks in a frame", () => {
  const block = async (write: (s: SseStream) => void) => {
    const port = await serve((s) => {
      write(s);
      s.close();
    });
    const { seen } = await post(port);
    await vi.waitFor(() => expect(seen.ended).toBe(true));
    expect(seen.text.startsWith(OPENED)).toBe(true);
    return seen.text.slice(OPENED.length);
  };

  it("data cannot end its event and start another", async () => {
    const text = await block((s) => s.write("note", "a\nb\r\n\r\nevent: forged\rdata: x", "7"));
    expect(text).toBe(
      "id: 7\nevent: note\ndata: a\ndata: b\ndata: \ndata: event: forged\ndata: data: x\n\n",
    );
  });

  it("an event name or id stays on its line", async () => {
    const text = await block((s) => {
      s.write("note\ndata: forged", "{}", "7\nevent: forged");
      s.writeId?.("8\r\ndata: forged");
    });
    expect(text).toBe(
      "id: 7 event: forged\nevent: note data: forged\ndata: {}\n\nid: 8 data: forged\n\n",
    );
  });

  it("text without line breaks goes out unchanged", async () => {
    expect(await block((s) => s.write("note", '{"a":"x\\ny"}'))).toBe(
      'event: note\ndata: {"a":"x\\ny"}\n\n',
    );
  });
});
