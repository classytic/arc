/**
 * A body refused by `additionalProperties: false` names the key it did not understand: the detail's
 * `path` is the key's own path and its `message` quotes it, at the top level and nested.
 */

import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { errorHandlerPlugin } from "../../src/plugins/errorHandler.js";

interface ErrorBody {
  code: string;
  details?: Array<{ path?: string; code?: string; message?: string; meta?: Record<string, unknown> }>;
}

describe("errorHandler: an unknown body key is named", () => {
  let app: FastifyInstance;
  afterEach(async () => {
    if (app) await app.close().catch(() => {});
  });

  async function boot() {
    // arc compiles its own routes with `removeAdditional: false`; the same here, so AJV refuses.
    app = Fastify({ logger: false, ajv: { customOptions: { removeAdditional: false } } });
    await app.register(errorHandlerPlugin);
    app.post(
      "/payments",
      {
        schema: {
          body: {
            type: "object",
            additionalProperties: false,
            properties: {
              amount: { type: "integer" },
              lines: {
                type: "array",
                items: { type: "object", additionalProperties: false, properties: { sequence: { type: "integer" } } },
              },
            },
          },
        },
      },
      async () => ({ ok: true }),
    );
    await app.ready();
  }

  it("a top-level unknown key is the detail's path and is quoted in its message", async () => {
    await boot();
    const res = await app.inject({ method: "POST", url: "/payments", payload: { amount: 100_000, tip: 5 } });
    expect(res.statusCode).toBe(400);
    const body = JSON.parse(res.body) as ErrorBody;
    expect(body.code).toBe("arc.validation_error");
    expect(body.details?.[0]).toMatchObject({
      path: "tip",
      code: "additionalProperties",
      message: "unknown field 'tip'",
      meta: { field: "tip" },
    });
  });

  it("a nested unknown key carries its full path", async () => {
    await boot();
    const res = await app.inject({ method: "POST", url: "/payments", payload: { lines: [{ sequence: 1, colour: "white" }] } });
    expect(res.statusCode).toBe(400);
    const body = JSON.parse(res.body) as ErrorBody;
    expect(body.details?.[0]).toMatchObject({ path: "lines/0/colour", message: "unknown field 'colour'" });
  });
});
