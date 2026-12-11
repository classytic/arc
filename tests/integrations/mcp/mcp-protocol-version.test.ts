/**
 * mcpPlugin serves MCP 2026-07-28 and 2025 clients on one endpoint: both connect and
 * tools see arc's identity; every request of either is authenticated; GET / DELETE
 * answer 405; a 401 carries the OAuth challenge under Better Auth.
 */

import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { defineTool } from "../../../src/integrations/mcp/index.js";
import { mcpPlugin } from "../../../src/integrations/mcp/mcpPlugin.js";
import type { BetterAuthHandler } from "../../../src/integrations/mcp/types.js";

const whoami = defineTool("whoami", {
  description: "Echo the caller",
  handler: async (_input, ctx) => {
    const http = (ctx.extra as { http?: { authInfo?: { clientId?: string } } }).http;
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify({
            user: ctx.session?.userId,
            sdkClientId: http?.authInfo?.clientId,
          }),
        },
      ],
    };
  },
});

const rows = defineTool("rows", {
  description: "A list result",
  handler: async () => ({
    content: [{ type: "text", text: '[{"id":1}]' }],
    structuredContent: [{ id: 1 }],
  }),
});

let app: FastifyInstance | undefined;
const clients: Client[] = [];
afterEach(async () => {
  for (const c of clients.splice(0)) await c.close();
  await app?.close();
  app = undefined;
});

async function listen(): Promise<URL> {
  app = Fastify({ logger: false });
  await app.register(mcpPlugin, {
    resources: [],
    extraTools: [whoami, rows],
    auth: (headers) =>
      headers["x-who"] ? { userId: headers["x-who"], clientId: `${headers["x-who"]}-app` } : null,
  });
  const address = await app.listen({ port: 0, host: "127.0.0.1" });
  return new URL(`${address}/mcp`);
}

function transport(url: URL) {
  return new StreamableHTTPClientTransport(url, { requestInit: { headers: { "x-who": "alice" } } });
}

describe("mcpPlugin — 2026-07-28 and 2025 on one endpoint", () => {
  it("a negotiating client lands on 2026-07-28 and the tool sees arc's identity", async () => {
    const client = new Client(
      { name: "modern", version: "1.0.0" },
      { versionNegotiation: { mode: "auto" } },
    );
    clients.push(client);
    await client.connect(transport(await listen()));
    expect(client.getNegotiatedProtocolVersion()).toBe("2026-07-28");

    const result = await client.callTool({ name: "whoami", arguments: {} });
    const text = (result.content as Array<{ text: string }>)[0]?.text ?? "";
    // `session` is arc's identity; `http.authInfo` is the SDK pass-through.
    expect(JSON.parse(text)).toEqual({ user: "alice", sdkClientId: "alice-app" });
  });

  it("a 2025-era client (the SDK client's default) connects and every call carries arc's identity", async () => {
    const client = new Client({ name: "legacy", version: "1.0.0" });
    clients.push(client);
    await client.connect(transport(await listen()));
    expect(client.getNegotiatedProtocolVersion()).toMatch(/^2025-/);
    expect((await client.listTools()).tools.map((t) => t.name)).toEqual(["whoami", "rows"]);
    const result = await client.callTool({ name: "whoami", arguments: {} });
    const text = (result.content as Array<{ text: string }>)[0]?.text ?? "";
    expect(JSON.parse(text)).toEqual({ user: "alice", sdkClientId: "alice-app" });
    // A 2025 client takes an object only: the SDK wraps a list result for it.
    const listed = await client.callTool({ name: "rows", arguments: {} });
    expect(listed.structuredContent).toEqual({ result: [{ id: 1 }] });
  });

  it("every request of either revision is authenticated", async () => {
    const url = await listen();
    for (const options of [undefined, { versionNegotiation: { mode: "auto" as const } }]) {
      const anonymous = new Client({ name: "anonymous", version: "1.0.0" }, options);
      await expect(anonymous.connect(new StreamableHTTPClientTransport(url))).rejects.toThrow();
    }
    for (const method of ["initialize", "tools/list", "tools/call"]) {
      const res = await app?.inject({
        method: "POST",
        url: "/mcp",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        payload: { jsonrpc: "2.0", id: 1, method, params: {} },
      });
      expect(res?.statusCode, method).toBe(401);
    }
  });

  it("a raw 2025 `initialize` is answered in the caller's revision, with no session", async () => {
    await listen();
    const res = await app?.inject({
      method: "POST",
      url: "/mcp",
      headers: {
        "x-who": "alice",
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      payload: {
        jsonrpc: "2.0",
        id: 7,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "t", version: "0" },
        },
      },
    });
    expect(res?.statusCode).toBe(200);
    expect(res?.headers["mcp-session-id"]).toBeUndefined();
    expect(res?.body).toContain('"protocolVersion":"2025-06-18"');
  });

  it("GET and DELETE answer 405 with Allow: POST", async () => {
    await listen();
    for (const method of ["GET", "DELETE"] as const) {
      const res = await app?.inject({ method, url: "/mcp", headers: { "x-who": "alice" } });
      expect(res?.statusCode).toBe(405);
      expect(res?.headers.allow).toBe("POST");
    }
  });

  it("health names the protocol revision", async () => {
    await listen();
    const res = await app?.inject({ method: "GET", url: "/mcp/health" });
    expect(res?.json()).toEqual({ status: "ok", protocolVersion: "2026-07-28" });
  });
});

describe("mcpPlugin — 401 challenge", () => {
  const discover = {
    jsonrpc: "2.0",
    id: 1,
    method: "server/discover",
    params: {
      _meta: {
        "io.modelcontextprotocol/protocolVersion": "2026-07-28",
        "io.modelcontextprotocol/clientInfo": { name: "t", version: "0" },
        "io.modelcontextprotocol/clientCapabilities": {},
      },
    },
  };
  const headers = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "mcp-protocol-version": "2026-07-28",
    "mcp-method": "server/discover",
  };

  it("Better Auth: points the client at the protected-resource metadata", async () => {
    const betterAuth: BetterAuthHandler = {
      api: { getMcpSession: async () => null },
      handler: async () => new Response("{}"),
    };
    app = Fastify({ logger: false });
    await app.register(mcpPlugin, { resources: [], auth: betterAuth });
    const res = await app.inject({
      method: "POST",
      url: "/mcp",
      headers: { ...headers, host: "api.example.com" },
      payload: discover,
    });
    expect(res.statusCode).toBe(401);
    expect(res.headers["www-authenticate"]).toBe(
      'Bearer resource_metadata="http://api.example.com/.well-known/oauth-protected-resource"',
    );
  });

  it("custom resolver: 401 without a Bearer challenge (may be an API-key gate)", async () => {
    app = Fastify({ logger: false });
    await app.register(mcpPlugin, { resources: [], auth: () => null });
    const res = await app.inject({ method: "POST", url: "/mcp", headers, payload: discover });
    expect(res.statusCode).toBe(401);
    expect(res.headers["www-authenticate"]).toBeUndefined();
  });

  it("custom resolver fronting its own OAuth server: sends the host's authChallenge", async () => {
    app = Fastify({ logger: false });
    await app.register(mcpPlugin, {
      resources: [],
      auth: () => null,
      authChallenge: (req) =>
        `Bearer resource_metadata="${req.protocol}://${req.host}/.well-known/oauth-protected-resource/mcp"`,
    });
    const res = await app.inject({
      method: "POST",
      url: "/mcp",
      headers: { ...headers, host: "cloud.example.com" },
      payload: discover,
    });
    expect(res.statusCode).toBe(401);
    expect(res.headers["www-authenticate"]).toBe(
      'Bearer resource_metadata="http://cloud.example.com/.well-known/oauth-protected-resource/mcp"',
    );
  });

  it("authChallenge as a fixed string", async () => {
    app = Fastify({ logger: false });
    const fixed =
      'Bearer resource_metadata="https://cloud.example.com/.well-known/oauth-protected-resource/mcp"';
    await app.register(mcpPlugin, { resources: [], auth: () => null, authChallenge: fixed });
    const res = await app.inject({ method: "POST", url: "/mcp", headers, payload: discover });
    expect(res.statusCode).toBe(401);
    expect(res.headers["www-authenticate"]).toBe(fixed);
  });
});
