/**
 * Every error answers arc's flat `ErrorContract` (`{ code, message, status, correlationId }`), never Fastify's
 * default `{ statusCode, error, message }` or a bare `{ error }`: a throwing auth service and a malformed JSON body
 * on a Better Auth route, and a docs route's role refusal.
 */

import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { type BetterAuthHandler, createBetterAuthAdapter } from "../../src/auth/betterAuth.js";
import { openApiPlugin } from "../../src/docs/index.js";
import { createApp } from "../../src/factory/createApp.js";

let app: FastifyInstance | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});

const throwingAuth: BetterAuthHandler = {
  handler: async () => {
    throw new Error("connect ECONNREFUSED 10.0.0.7:27017");
  },
};

async function boot(auth: BetterAuthHandler) {
  app = await createApp({
    runtime: "memory",
    preset: "production",
    logger: false,
    auth: { type: "betterAuth", betterAuth: createBetterAuthAdapter({ auth }) },
  });
  await app.ready();
  return app;
}

function expectFlat(body: Record<string, unknown>, status: number) {
  expect(body).toMatchObject({ status, code: expect.any(String), message: expect.any(String) });
  expect(body).not.toHaveProperty("statusCode");
  expect(body).not.toHaveProperty("error");
  expect(body.correlationId).toEqual(expect.any(String));
}

describe("Better Auth routes answer the flat error contract", () => {
  it("a throwing auth service is a flat 500 with no driver text", async () => {
    const instance = await boot(throwingAuth);
    const res = await instance.inject({
      method: "POST",
      url: "/api/auth/sign-in/email",
      payload: { email: "a@b.test", password: "x" },
    });
    expect(res.statusCode).toBe(500);
    expectFlat(res.json(), 500);
    expect(res.json().code).toBe("arc.auth.service_error");
    expect(res.body).not.toMatch(/ECONNREFUSED|10\.0\.0\.7/);
  });

  it("a docs route refusing a caller without the role is a flat 403", async () => {
    app = await createApp({ runtime: "memory", preset: "production", logger: false, auth: false });
    await app.register(openApiPlugin, { authRoles: ["admin"] });
    await app.ready();
    const res = await app.inject({ method: "GET", url: "/_docs/openapi.json" });
    expect(res.statusCode).toBe(403);
    expectFlat(res.json(), 403);
  });

  it("a malformed JSON body is a flat 400", async () => {
    const instance = await boot(throwingAuth);
    const res = await instance.inject({
      method: "POST",
      url: "/api/auth/sign-in/email",
      headers: { "content-type": "application/json" },
      payload: '{"email":',
    });
    expect(res.statusCode).toBe(400);
    expectFlat(res.json(), 400);
    expect(res.json().code).toBe("arc.bad_request");
  });
});
