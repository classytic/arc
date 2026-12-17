/**
 * `pipeUIMessageStreamToReply` over a real socket.
 *
 * `inject()` never disconnects, so two faults stayed invisible to it:
 *   - a POST stream was cut after its first chunk, because the request's `close`
 *     fires once the body has been read, not when the client leaves;
 *   - from Fastify 5.12.9 an awaited `reply` never settles after a client abort,
 *     so host cleanup after the call (even in a `finally`) never ran.
 */

import { type AddressInfo, connect } from "node:net";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { pipeUIMessageStreamToReply } from "../../src/utils/streaming.js";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const GET = "GET /s HTTP/1.1\r\nHost: x\r\n\r\n";
const POST =
  "POST /s HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: 2\r\n\r\n{}";

describe.each([
  ["GET", GET],
  ["POST", POST],
])("pipeUIMessageStreamToReply over a socket (%s)", (_method, request) => {
  let app: FastifyInstance | undefined;
  afterEach(async () => {
    app?.server.closeAllConnections();
    await app?.close();
    app = undefined;
  });

  async function open(makeStream: () => ReadableStream<unknown>, signal?: AbortSignal) {
    const settled = vi.fn();
    app = Fastify();
    app.route({
      method: ["GET", "POST"],
      url: "/s",
      handler: async (_req, reply) => {
        try {
          await pipeUIMessageStreamToReply(reply, makeStream(), { signal });
        } finally {
          settled();
        }
      },
    });
    await app.listen({ port: 0, host: "127.0.0.1" });
    const socket = connect((app.server.address() as AddressInfo).port, "127.0.0.1");
    socket.on("error", () => {});
    let received = "";
    socket.on("data", (data) => {
      received += data;
    });
    socket.write(request);
    return { socket, settled, received: () => received };
  }

  it("delivers every chunk to a client that stays connected", async () => {
    let n = 0;
    const { settled, received } = await open(
      () =>
        new ReadableStream({
          async pull(controller) {
            await sleep(10);
            if (n === 5) controller.close();
            else controller.enqueue({ n: n++ });
          },
        }),
    );
    await vi.waitFor(() => expect(settled).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(received()).toContain('data: {"n":4}'));
    expect(received().match(/^data: /gm)).toHaveLength(5);
  });

  it("cancels the source and settles when the client leaves, even while the source is idle", async () => {
    const cancel = vi.fn();
    const { socket, settled, received } = await open(
      () =>
        new ReadableStream({
          start(controller) {
            controller.enqueue({ first: true });
          },
          cancel,
        }),
    );
    await vi.waitFor(() => expect(received()).toContain('data: {"first":true}'));
    await sleep(50);
    expect(cancel).not.toHaveBeenCalled();
    expect(settled).not.toHaveBeenCalled();

    socket.destroy();
    await vi.waitFor(() => expect(cancel).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(settled).toHaveBeenCalledOnce());
  });

  it("ends the reply and settles when the caller's signal aborts", async () => {
    const cancel = vi.fn();
    const abort = new AbortController();
    const { settled, received } = await open(
      () =>
        new ReadableStream({
          start(controller) {
            controller.enqueue({ first: true });
          },
          cancel,
        }),
      abort.signal,
    );
    await vi.waitFor(() => expect(received()).toContain('data: {"first":true}'));
    abort.abort();
    await vi.waitFor(() => expect(settled).toHaveBeenCalledOnce());
    expect(cancel).toHaveBeenCalledOnce();
  });

  it("cancels a source handed over after the signal already aborted", async () => {
    const cancel = vi.fn();
    const { settled } = await open(() => new ReadableStream({ cancel }), AbortSignal.abort());
    await vi.waitFor(() => expect(settled).toHaveBeenCalledOnce());
    expect(cancel).toHaveBeenCalledOnce();
  });
});
