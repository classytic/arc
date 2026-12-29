/** Shutdown with MCP requests open: a subscription stream ends, a running tool call finishes. */
import http from "node:http";
import type { AddressInfo } from "node:net";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, expect, it, vi } from "vitest";
import { defineTool, mcpPlugin } from "../../../src/integrations/mcp/index.js";

let app: FastifyInstance | undefined;
const clients: http.IncomingMessage[] = [];
afterEach(async () => {
  for (const client of clients.splice(0)) client.destroy();
  await app?.close();
  app = undefined;
});

let release = (): void => {};
let started = false;

async function serve() {
  started = false;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const slow = defineTool("slow", {
    description: "Waits for the test",
    input: {},
    handler: async () => {
      started = true;
      await gate;
      return { content: [{ type: "text", text: "finished" }] };
    },
  });
  app = Fastify({ logger: false });
  await app.register(mcpPlugin, { resources: [], extraTools: [slow], auth: false });
  await app.listen({ port: 0, host: "127.0.0.1" });
  return (app.server.address() as AddressInfo).port;
}

const KEY = "io.modelcontextprotocol/";
async function send(port: number, method: string, params: Record<string, unknown>) {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "mcp-protocol-version": "2026-07-28",
    "mcp-method": method,
  };
  if (typeof params.name === "string") headers["mcp-name"] = params.name;
  const _meta = {
    [`${KEY}protocolVersion`]: "2026-07-28",
    [`${KEY}clientInfo`]: { name: "test", version: "1" },
    [`${KEY}clientCapabilities`]: {},
  };
  const seen = { text: "", ended: false, status: 0 };
  const req = http.request({ port, host: "127.0.0.1", path: "/mcp", method: "POST", headers });
  req.on("error", () => (seen.ended = true));
  req.on("response", (res) => {
    clients.push(res);
    seen.status = res.statusCode ?? 0;
    res.on("data", (chunk: Buffer) => (seen.text += chunk.toString()));
    res.on("end", () => (seen.ended = true));
    res.on("error", () => (seen.ended = true));
  });
  req.end(JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: { ...params, _meta } }));
  return seen;
}

const listen = (port: number) =>
  send(port, "subscriptions/listen", { notifications: { toolsListChanged: true } });

const closeWithin = (ms: number) =>
  Promise.race([
    app?.close().then(() => "closed"),
    new Promise((resolve) => setTimeout(resolve, ms, "still waiting")),
  ]);

it("an open subscription ends with its result instead of holding the shutdown", async () => {
  const port = await serve();
  const stream = await listen(port);
  await vi.waitFor(() => expect(stream.text).toContain("subscriptions/acknowledged"));
  expect(stream.ended).toBe(false);
  expect(await closeWithin(2_000)).toBe("closed");
  await vi.waitFor(() => expect(stream.ended).toBe(true));
  // The protocol's own ending: the request is answered, so the client knows it was not cut off.
  expect(stream.text).toMatch(/"id":1/);
  expect(stream.text).toMatch(/"result":/);
});

it("a tool call already running still answers", async () => {
  const port = await serve();
  const stream = await listen(port);
  await vi.waitFor(() => expect(stream.text).toContain("subscriptions/acknowledged"));
  const call = await send(port, "tools/call", { name: "slow", arguments: {} });
  await vi.waitFor(() => expect(started).toBe(true));

  const closing = closeWithin(5_000);
  await vi.waitFor(() => expect(stream.ended).toBe(true));
  expect(call.ended).toBe(false);
  release();
  await vi.waitFor(() => expect(call.ended).toBe(true));
  expect(call.status).toBe(200);
  expect(call.text).toContain("finished");
  await closing;
});
