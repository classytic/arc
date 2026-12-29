/**
 * The workflow run stream is an ordinary `openSseStream` stream: bounded behind a client that stops
 * reading, ended at shutdown, and never able to throw into the engine that emits the events.
 */
import { EventEmitter } from "node:events";
import http from "node:http";
import type { AddressInfo } from "node:net";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, expect, it, vi } from "vitest";
import {
  streamlinePlugin,
  type WorkflowLike,
  type WorkflowRunLike,
} from "../../src/integrations/streamline.js";

let app: FastifyInstance | undefined;
const clients: http.IncomingMessage[] = [];
afterEach(async () => {
  for (const client of clients.splice(0)) client.destroy();
  await app?.close();
  app = undefined;
});

async function open(opts: { paused?: boolean } = {}) {
  const bus = new EventEmitter();
  const run: WorkflowRunLike = {
    _id: "run-1",
    workflowId: "order",
    status: "running",
    createdAt: new Date(),
    updatedAt: new Date(),
  };
  const answer = async () => run;
  const wf: WorkflowLike = {
    definition: { id: "order", name: "order", steps: {} },
    engine: { start: answer, execute: answer, resume: answer, cancel: answer, get: answer },
    start: answer,
    resume: answer,
    cancel: answer,
    get: answer,
    container: {
      eventBus: {
        on: (e: string, l: (...a: unknown[]) => void) => void bus.on(e, l),
        off: (e: string, l: (...a: unknown[]) => void) => void bus.off(e, l),
      },
    },
  };
  const server = Fastify({ logger: false });
  app = server;
  await app.register(streamlinePlugin, { workflows: [wf], auth: false, enableStreaming: true });
  let raw: http.ServerResponse | undefined;
  app.server.on("request", (_req, res) => (raw = res));
  await app.listen({ port: 0, host: "127.0.0.1" });
  const res = await new Promise<http.IncomingMessage>((resolve, reject) => {
    http
      .get(
        {
          port: (server.server.address() as AddressInfo).port,
          host: "127.0.0.1",
          path: "/workflows/order/runs/run-1/stream",
        },
        resolve,
      )
      .on("error", reject);
  });
  clients.push(res);
  const seen = { text: "", ended: false };
  res.on("error", () => {});
  res.on("close", () => (seen.ended = true));
  if (opts.paused) res.pause();
  else res.on("data", (chunk: Buffer) => (seen.text += chunk.toString()));
  await vi.waitFor(() => expect(bus.listenerCount("step:completed")).toBe(1));
  return { bus, raw: () => raw, seen };
}

it("drops a client that stops reading instead of buffering its events", async () => {
  const { bus, raw } = await open({ paused: true });
  const payload = { runId: "run-1", output: "x".repeat(64 * 1024) };
  let peak = 0;
  for (let round = 0; round < 200 && bus.listenerCount("step:completed") > 0; round++) {
    for (let i = 0; i < 20; i++) bus.emit("step:completed", payload);
    peak = Math.max(peak, raw()?.writableLength ?? 0);
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  expect(bus.listenerCount("step:completed")).toBe(0);
  expect(raw()?.destroyed).toBe(true);
  // The 1 MiB budget plus the one frame that crossed it.
  expect(peak).toBeLessThan(1.2 * 1024 * 1024);
});

it("ends with the app instead of holding its shutdown", async () => {
  const { seen } = await open();
  const closed = await Promise.race([
    app?.close().then(() => "closed"),
    new Promise((resolve) => setTimeout(resolve, 2_000, "still waiting for the stream")),
  ]);
  expect(closed).toBe("closed");
  await vi.waitFor(() => expect(seen.ended).toBe(true));
});

it("a payload that cannot be serialized ends the stream, not the engine's emit", async () => {
  const { bus, seen } = await open();
  await vi.waitFor(() => expect(seen.text).toContain("event: workflow:snapshot"));
  expect(() => bus.emit("step:completed", { runId: "run-1", total: 10n })).not.toThrow();
  await vi.waitFor(() => expect(seen.ended).toBe(true));
  expect(bus.listenerCount("step:completed")).toBe(0);
});
