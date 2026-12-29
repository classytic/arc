/**
 * MCP Plugin — hardening regressions
 *
 *  - The fastify decorator is a per-prefix Map, so registering mcpPlugin at
 *    several prefixes exposes every prefix's tool list, not just the first.
 *  - DNS-rebinding protection (Host / Origin) on the MCP routes.
 *
 * Strategy: build a fastify app, register mcpPlugin, then inject HTTP
 * requests OR inspect the decorator.
 */

import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";

// ============================================================================
// Helpers
// ============================================================================

async function loadMcpPlugin() {
  const mod = await import("../../../src/integrations/mcp/mcpPlugin.js");
  return mod.mcpPlugin;
}

// ============================================================================
// #7 — Per-prefix decorator map
// ============================================================================

describe("MCP hardening — per-prefix decorator registrations", () => {
  let app: FastifyInstance;

  afterEach(async () => {
    await app?.close().catch(() => {});
  });

  it("single registration: registrations map has one entry at the declared prefix", async () => {
    const mcpPlugin = await loadMcpPlugin();

    app = Fastify({ logger: false });
    await app.register(mcpPlugin, {
      resources: [],
      auth: false,
      prefix: "/mcp/catalog",
    });
    await app.ready();

    expect(app.mcp).toBeTruthy();
    expect(app.mcp?.registrations.size).toBe(1);
    expect(app.mcp?.registrations.has("/mcp/catalog")).toBe(true);
    expect(app.mcp?.get("/mcp/catalog")).toBeTruthy();
  });

  it("multiple registrations: each prefix is tracked independently", async () => {
    const mcpPlugin = await loadMcpPlugin();

    app = Fastify({ logger: false });
    await app.register(mcpPlugin, {
      resources: [],
      auth: false,
      prefix: "/mcp/catalog",
    });
    await app.register(mcpPlugin, {
      resources: [],
      auth: false,
      prefix: "/mcp/orders",
    });
    await app.ready();

    expect(app.mcp?.registrations.size).toBe(2);
    expect(app.mcp?.registrations.has("/mcp/catalog")).toBe(true);
    expect(app.mcp?.registrations.has("/mcp/orders")).toBe(true);

    const catalog = app.mcp?.get("/mcp/catalog");
    const orders = app.mcp?.get("/mcp/orders");
    expect(catalog).toBeTruthy();
    expect(orders).toBeTruthy();
    expect(catalog).not.toBe(orders);
  });

  it("the top-level resourceNames getter reads the first registration", async () => {
    const mcpPlugin = await loadMcpPlugin();

    app = Fastify({ logger: false });
    await app.register(mcpPlugin, { resources: [], auth: false });
    await app.ready();

    expect(app.mcp?.resourceNames).toEqual([]);
    expect(app.mcp?.get("/mcp")?.toolNames).toEqual([]);
  });

  it("duplicate prefix registration is rejected (either by mcpPlugin guard or fastify's route-conflict detection)", async () => {
    // Fastify's route registration runs before our plugin-level guard, so the
    // exact error message is implementation-defined. Either outcome is
    // correct — what matters is that silent double-registration doesn't
    // happen (the regression we're preventing).
    const mcpPlugin = await loadMcpPlugin();

    app = Fastify({ logger: false });
    await app.register(mcpPlugin, {
      resources: [],
      auth: false,
      prefix: "/mcp",
    });
    await expect(
      app.register(mcpPlugin, {
        resources: [],
        auth: false,
        prefix: "/mcp",
      }),
    ).rejects.toThrow(/already (registered|declared)/);
  });
});

// ============================================================================
// DNS-rebinding protection — Host / Origin validation on the MCP routes
// ============================================================================

describe("MCP hardening — DNS-rebinding protection", () => {
  let app: FastifyInstance;

  afterEach(async () => {
    await app?.close().catch(() => {});
    vi.restoreAllMocks();
  });

  // A 2026-07-28 `server/discover`: the envelope in `_meta` plus the
  // standard headers the SDK requires to agree with it.
  const DISCOVER = {
    jsonrpc: "2.0",
    id: 1,
    method: "server/discover",
    params: {
      _meta: {
        "io.modelcontextprotocol/protocolVersion": "2026-07-28",
        "io.modelcontextprotocol/clientInfo": { name: "c", version: "0" },
        "io.modelcontextprotocol/clientCapabilities": {},
      },
    },
  };

  async function build(opts: Record<string, unknown>) {
    const mcpPlugin = await loadMcpPlugin();
    const f = Fastify({ logger: false });
    await f.register(mcpPlugin, { resources: [], ...opts });
    await f.ready();
    return f;
  }

  const post = (f: FastifyInstance, headers: Record<string, string>) =>
    f.inject({
      method: "POST",
      url: "/mcp",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2026-07-28",
        "mcp-method": "server/discover",
        ...headers,
      },
      payload: DISCOVER,
    });

  it("auth:false — a rebound Host is REFUSED (the attack this exists for)", async () => {
    // The attack: a page the developer visits POSTs to 127.0.0.1:<port>. If an
    // attacker-controlled name resolves to loopback the browser treats the
    // response as same-origin and can READ every tool's output. The forged
    // request carries the attacker's `Host` — which is the signal we reject on.
    app = await build({ auth: false });
    const res = await post(app, { host: "evil.example.com" });
    expect(res.statusCode).toBe(403);
    // JSON-RPC envelope, not arc's REST ErrorContract — the caller speaks JSON-RPC.
    expect(res.json()).toMatchObject({ jsonrpc: "2.0", error: { code: -32000 }, id: null });
  });

  it("auth:false — localhost Host is allowed (protection must not break dev)", async () => {
    app = await build({ auth: false });
    expect((await post(app, { host: "127.0.0.1:9000" })).statusCode).toBeLessThan(400);
  });

  it("an encoded path is refused like the plain one", async () => {
    // The router decodes `/%6dcp` to `/mcp`; a check on `request.url` did not.
    app = await build({ auth: false });
    for (const url of ["/%6dcp", "/m%63p?x=1", "/mcp"]) {
      const res = await app.inject({
        method: "POST",
        url,
        headers: { host: "evil.example.com", "content-type": "application/json" },
        payload: DISCOVER,
      });
      expect(res.statusCode, url).toBe(403);
    }
  });

  it("a present but unlisted Origin is refused; an absent Origin passes", async () => {
    // Non-browser MCP clients send no Origin — rejecting those would break
    // every CLI client. Only a PRESENT, unlisted Origin is an attack signal.
    app = await build({ auth: false });
    expect(
      (await post(app, { host: "localhost", origin: "https://evil.example.com" })).statusCode,
    ).toBe(403);
    expect((await post(app, { host: "localhost" })).statusCode).toBeLessThan(400);
  });

  it("DEFAULTS OFF when auth is configured — else every production deploy 403s", async () => {
    // A real deployment answers on its own domain, whose Host is not localhost.
    // Defaulting protection on would reject it. With auth configured the
    // credential is the gate, so the default must be off.
    app = await build({ auth: async () => ({ userId: "u1" }) });
    expect((await post(app, { host: "mcp.example.com" })).statusCode).not.toBe(403);
  });

  it("opt-in works for a localhost server that DOES use auth", async () => {
    app = await build({ auth: async () => ({ userId: "u1" }), dnsRebindingProtection: {} });
    expect((await post(app, { host: "evil.example.com" })).statusCode).toBe(403);
  });

  it("`false` disables it for a deliberately-public auth:false endpoint", async () => {
    app = await build({ auth: false, dnsRebindingProtection: false });
    expect((await post(app, { host: "anything.example.com" })).statusCode).not.toBe(403);
  });

  it("allowedHosts names a real public deployment", async () => {
    app = await build({
      auth: false,
      dnsRebindingProtection: { allowedHosts: ["mcp.example.com"] },
    });
    expect((await post(app, { host: "mcp.example.com" })).statusCode).not.toBe(403);
    expect((await post(app, { host: "evil.example.com" })).statusCode).toBe(403);
  });

  it("the health probe is EXEMPT — guarding it would restart-loop k8s", async () => {
    // Probes send a Host nobody can enumerate ahead of time (pod IP, LB name).
    // The attack's prize is the tool surface on POST, not liveness.
    app = await build({ auth: false });
    const res = await app.inject({
      method: "GET",
      url: "/mcp/health",
      headers: { host: "10.1.2.3:8080" },
    });
    expect(res.statusCode).toBe(200);
  });

  it("does NOT apply to routes the plugin does not own", async () => {
    // `fp()` skips encapsulation, so an app-wide hook would impose Host validation
    // on every route in the host app. The guard is a hook of the MCP routes only.
    const mcpPlugin = await loadMcpPlugin();
    app = Fastify({ logger: false });
    await app.register(mcpPlugin, { resources: [], auth: false });
    app.get("/unrelated", async () => ({ ok: true }));
    app.get("/mcp-docs", async () => ({ ok: true }));
    await app.ready();
    for (const url of ["/unrelated", "/mcp-docs"]) {
      const res = await app.inject({
        method: "GET",
        url,
        headers: { host: "evil.example.com" },
      });
      expect(res.statusCode, url).toBe(200);
    }
  });
});

// ============================================================================
// CORS — a browser client must be able to read the answer
// ============================================================================

describe("MCP hardening — CORS headers reach the raw response", () => {
  let app: FastifyInstance;
  afterEach(async () => {
    await app?.close().catch(() => {});
  });

  it("answers an allowed origin with the app's CORS headers, and no other", async () => {
    const { createApp } = await import("../../../src/factory/index.js");
    const mcpPlugin = await loadMcpPlugin();
    app = await createApp({
      logger: false,
      preset: "testing",
      auth: false,
      cors: { origin: ["https://app.example.com"], credentials: true },
      plugins: async (f) => {
        await f.register(mcpPlugin, { resources: [], auth: false, dnsRebindingProtection: false });
      },
    });
    const call = (origin: string) =>
      app.inject({
        method: "POST",
        url: "/mcp",
        headers: {
          origin,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        payload: { jsonrpc: "2.0", id: 1, method: "tools/list" },
      });

    const allowed = await call("https://app.example.com");
    expect(allowed.statusCode).toBe(200);
    expect(allowed.headers["access-control-allow-origin"]).toBe("https://app.example.com");
    expect(allowed.headers["access-control-allow-credentials"]).toBe("true");
    expect(allowed.headers.vary).toContain("Origin");

    const other = await call("https://evil.example.com");
    expect(other.headers["access-control-allow-origin"]).toBeUndefined();
  });
});
