import helmet from "@fastify/helmet";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { productionPreset } from "../../src/factory/presets.js";
import { registerHelmet } from "../../src/factory/security/helmetHeaders.js";
import type { HelmetOptions } from "../../src/factory/types/security.js";

const apps: FastifyInstance[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

async function build(options: HelmetOptions, viaArc: boolean): Promise<FastifyInstance> {
  const app = Fastify();
  apps.push(app);
  if (viaArc) await registerHelmet(app, helmet as never, options);
  else await app.register(helmet, options as never);
  app.get("/", async () => ({ ok: true }));
  app.get("/framed", { helmet: { frameguard: { action: "deny" } } } as never, async () => "x");
  app.get("/bare", { helmet: false } as never, async () => "x");
  return app;
}

async function headers(app: FastifyInstance, url: string): Promise<Record<string, unknown>> {
  const { date: _date, ...rest } = (await app.inject(url)).headers;
  return rest;
}

describe("registerHelmet", () => {
  const preset = productionPreset.helmet as HelmetOptions;

  it.each([
    ["the defaults", {}],
    ["the production preset", preset],
    ["CSP off", { contentSecurityPolicy: false }],
  ])(
    "sends exactly the plugin's headers, on the first request and after: %s",
    async (_n, options) => {
      const [arc, plain] = [await build(options, true), await build(options, false)];
      // A route of its own first: its headers must not become everyone's.
      for (const url of ["/framed", "/", "/", "/bare", "/framed", "/missing", "/"]) {
        expect(await headers(arc, url), url).toEqual(await headers(plain, url));
      }
    },
  );

  it("computes the policy per request when it can differ", async () => {
    let n = 0;
    const perRequest = await build(
      { contentSecurityPolicy: { directives: { defaultSrc: [() => `https://n${n++}.test`] } } },
      true,
    );
    const first = (await headers(perRequest, "/"))["content-security-policy"];
    expect((await headers(perRequest, "/"))["content-security-policy"]).not.toBe(first);

    const nonces = await build({ enableCSPNonces: true }, true);
    const nonce = (await headers(nonces, "/"))["content-security-policy"];
    expect((await headers(nonces, "/"))["content-security-policy"]).not.toBe(nonce);
  });
});
