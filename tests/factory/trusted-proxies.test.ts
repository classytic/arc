/**
 * `createApp({ trustedProxies })` is the one source of client identity: the rate-limit key, the
 * per-IP ceiling and `request.ip` itself. Behind Cloudflare every request arrives from an edge
 * address, so keying on the socket throttles all users as one; trusting a forwarded header from
 * anyone lets a client pick its own key.
 */
import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "../../src/factory/createApp.js";
import type { RequestScope } from "../../src/scope/types.js";

const CF_EDGE = "162.158.1.10"; // 162.158.0.0/15
const STRANGER = "198.51.100.66";

const apps: Array<{ close(): Promise<void> }> = [];
afterEach(async () => {
  while (apps.length) await apps.pop()?.close();
});

async function boot(
  options: Record<string, unknown> = {},
  rateLimit: Record<string, unknown> = {},
) {
  const lines: string[] = [];
  const app = await createApp({
    preset: "testing",
    auth: false,
    logger: { level: "warn", stream: { write: (line: string) => void lines.push(line) } } as never,
    rateLimit: { max: 1, timeWindow: "1 minute", ipCeiling: false, ...rateLimit },
    ...options,
    plugins: async (f) => {
      // Resolves a service scope from `x-api-key`, as an API-key authenticator would.
      const apiKey = async (req: { headers: Record<string, unknown>; scope?: RequestScope }) => {
        const key = req.headers["x-api-key"];
        if (typeof key === "string")
          req.scope = { kind: "service", clientId: key, organizationId: "org-1" } as RequestScope;
      };
      f.get("/ip", { preHandler: apiKey }, async (req) => ({ ip: req.ip }));
    },
  });
  apps.push(app);
  await app.ready();
  return { app, lines };
}

type App = Awaited<ReturnType<typeof boot>>["app"];
const call = (app: App, remoteAddress: string, headers: Record<string, string> = {}) =>
  app.inject({ method: "GET", url: "/ip", remoteAddress, headers });

describe("trustedProxies: Cloudflare", () => {
  it("two users behind Cloudflare get separate budgets", async () => {
    const { app } = await boot({ trustedProxies: { cloudflare: true } });
    const alice = await call(app, CF_EDGE, { "cf-connecting-ip": "203.0.113.1" });
    const bob = await call(app, CF_EDGE, { "cf-connecting-ip": "203.0.113.2" });
    expect([alice.statusCode, bob.statusCode]).toEqual([200, 200]);
    expect(alice.json()).toEqual({ ip: "203.0.113.1" }); // request.ip is the client
    expect((await call(app, CF_EDGE, { "cf-connecting-ip": "203.0.113.1" })).statusCode).toBe(429);
  });

  it("without it, the same two users share Cloudflare's edge address (the defect)", async () => {
    const { app } = await boot();
    expect((await call(app, CF_EDGE, { "cf-connecting-ip": "203.0.113.1" })).statusCode).toBe(200);
    expect((await call(app, CF_EDGE, { "cf-connecting-ip": "203.0.113.2" })).statusCode).toBe(429);
  });

  it("a non-Cloudflare peer cannot pick its key with spoofed headers, and is logged once", async () => {
    const { app, lines } = await boot({ trustedProxies: { cloudflare: true } });
    const first = await call(app, STRANGER, {
      "cf-connecting-ip": "203.0.113.1",
      "x-forwarded-for": "203.0.113.1",
    });
    expect(first.json()).toEqual({ ip: STRANGER });
    const second = await call(app, STRANGER, {
      "cf-connecting-ip": "203.0.113.2",
      "x-forwarded-for": "203.0.113.2",
    });
    expect(second.statusCode).toBe(429);
    expect(lines.filter((l) => l.includes("non-Cloudflare address"))).toHaveLength(1);
  });

  it("keys IPv6 clients by /64, so one host cannot rotate addresses", async () => {
    const { app } = await boot({ trustedProxies: { cloudflare: true } });
    const ip = (address: string) => ({ "cf-connecting-ip": address });
    expect((await call(app, CF_EDGE, ip("2001:db8:1:2::a"))).statusCode).toBe(200);
    expect((await call(app, CF_EDGE, ip("2001:db8:1:2:ffff::b"))).statusCode).toBe(429);
    expect((await call(app, CF_EDGE, ip("2001:db8:1:3::a"))).statusCode).toBe(200);
  });

  it("the per-IP ceiling counts the client, not the edge", async () => {
    const { app } = await boot(
      { trustedProxies: { cloudflare: true } },
      { max: 100, ipCeiling: 1 },
    );
    expect((await call(app, CF_EDGE, { "cf-connecting-ip": "203.0.113.1" })).statusCode).toBe(200);
    expect((await call(app, CF_EDGE, { "cf-connecting-ip": "203.0.113.2" })).statusCode).toBe(200);
    expect((await call(app, CF_EDGE, { "cf-connecting-ip": "203.0.113.1" })).statusCode).toBe(429);
  });
});

describe("trustedProxies: load balancer hops and CIDRs", () => {
  it("Cloud Run behind a GCP load balancer: hops walk X-Forwarded-For from the right", async () => {
    const { app } = await boot({ trustedProxies: { hops: 2 } });
    const res = await call(app, "169.254.8.1", {
      "x-forwarded-for": "6.6.6.6, 203.0.113.9, 35.191.4.4",
    });
    expect(res.json()).toEqual({ ip: "203.0.113.9" });
  });

  it("a proxy on loopback: its hop is honoured, a direct caller's header is not", async () => {
    const { app } = await boot({ trustedProxies: { cidrs: ["loopback"] } });
    const viaProxy = await call(app, "127.0.0.1", { "x-forwarded-for": "203.0.113.9" });
    const direct = await call(app, STRANGER, { "x-forwarded-for": "203.0.113.9" });
    expect([viaProxy.json(), direct.json()]).toEqual([{ ip: "203.0.113.9" }, { ip: STRANGER }]);
  });
});

describe("authenticated callers are keyed by identity first", () => {
  it("two API keys behind one address get separate budgets", async () => {
    const { app } = await boot({ trustedProxies: { cloudflare: true } });
    const from = (key: string) => ({ "cf-connecting-ip": "203.0.113.1", "x-api-key": key });
    expect((await call(app, CF_EDGE, from("key-a"))).statusCode).toBe(200);
    expect((await call(app, CF_EDGE, from("key-b"))).statusCode).toBe(200);
    expect((await call(app, CF_EDGE, from("key-a"))).statusCode).toBe(429);
  });
});

describe("trustedProxies boot refusals", () => {
  it("refuses trustProxy beside trustedProxies (two sources of request.ip)", async () => {
    await expect(
      createApp({
        preset: "testing",
        auth: false,
        logger: false,
        trustProxy: true,
        trustedProxies: { cloudflare: true },
      }),
    ).rejects.toThrow(/trustProxy and trustedProxies are both set/);
  });

  it("refuses a config that trusts nothing", async () => {
    await expect(
      createApp({ preset: "testing", auth: false, logger: false, trustedProxies: {} }),
    ).rejects.toThrow(/trusts nothing/);
  });
});
