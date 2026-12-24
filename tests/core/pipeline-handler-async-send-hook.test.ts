/**
 * A route whose resource declares a `pipe` answers once while an async `preSerialization`/`onSend` hook is
 * registered: the client gets the body, and nothing is logged as a reply sent twice.
 */

import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { defineResource } from "../../src/core/defineResource.js";
import { allowPublic } from "../../src/permissions/index.js";
import { intercept } from "../../src/pipeline/index.js";

let app: FastifyInstance | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});

describe("a piped route under an async send hook", () => {
  it("sends its answer once", async () => {
    const lines: string[] = [];
    const resource = defineResource({
      name: "probe",
      prefix: "/probe",
      crud: false,
      pipe: [intercept("pass", async (_ctx, next) => next())],
      routes: [
        {
          method: "GET",
          path: "/piped",
          permissions: allowPublic(),
          handler: async () => ({ status: 200, data: { ok: 1 } }),
        },
      ],
    });
    app = Fastify({ logger: { level: "warn", stream: { write: (l: string) => void lines.push(l) } } });
    const later = async (_req: unknown, _reply: unknown, payload: unknown) => {
      await new Promise((r) => setImmediate(r));
      return payload;
    };
    app.addHook("preSerialization", later);
    app.addHook("onSend", later);
    const statuses: number[] = [];
    app.addHook("onResponse", async (_req, reply) => void statuses.push(reply.statusCode));
    await app.register(resource.toPlugin());

    const res = await app.inject({ method: "GET", url: "/probe/piped" });
    await new Promise((r) => setTimeout(r, 20));

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ ok: 1 });
    expect(statuses).toEqual([200]);
    expect(lines).toEqual([]);
  });
});
