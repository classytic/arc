/**
 * A Zod codec in a request slot: the route's JSON Schema describes the WIRE input (the codec's
 * input side, a string for a query parameter), and the handler reads the decoded output.
 */

import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { defineResource } from "../../src/core/defineResource.js";
import { parsed, routeInput } from "../../src/core/routeInput.js";
import { createApp } from "../../src/factory/createApp.js";
import { allowPublic } from "../../src/permissions/index.js";
import { convertRouteSchema } from "../../src/utils/schemaConverter.js";

const intFromString = z.codec(z.string().regex(/^\d+$/), z.number().int().min(1), {
  decode: (s) => Number(s),
  encode: (n) => String(n),
});
const dateFromIso = z.codec(z.iso.datetime(), z.date(), {
  decode: (s) => new Date(s),
  encode: (d) => d.toISOString(),
});

const query = z.strictObject({
  limit: intFromString.optional(),
  active: z.stringbool().optional(),
  since: dateFromIso.optional(),
});

let app: FastifyInstance;
afterEach(async () => {
  await app?.close().catch(() => {});
});

describe("Zod codecs in a querystring", () => {
  it("describes the wire input: strings", () => {
    const { querystring } = convertRouteSchema({ querystring: query }) as {
      querystring: { properties: Record<string, Record<string, unknown>> };
    };
    expect(querystring.properties.limit).toMatchObject({ type: "string", pattern: "^\\d+$" });
    expect(querystring.properties.active).toMatchObject({ type: "string" });
    expect(querystring.properties.since).toMatchObject({ type: "string", format: "date-time" });
  });

  it("hands the handler the decoded values", async () => {
    const resource = defineResource({
      name: "ledgerline",
      adapter: { type: "mock", name: "mock", repository: {} } as never,
      permissions: { list: allowPublic() },
      routes: [
        {
          method: "GET",
          path: "/window",
          permissions: allowPublic(),
          ...routeInput({ querystring: query }),
          rawHandler: async (req, reply) => {
            const q = parsed(query, req.query);
            return reply.send({
              limit: q.limit,
              limitType: typeof q.limit,
              active: q.active,
              since: q.since instanceof Date ? q.since.toISOString() : null,
            });
          },
        },
      ],
    });
    app = await createApp({ logger: false, preset: "testing", auth: false, resources: [resource] });
    const ok = await app.inject({
      method: "GET",
      url: "/ledgerlines/window?limit=25&active=yes&since=2026-11-01T00:00:00Z",
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toEqual({
      limit: 25,
      limitType: "number",
      active: true,
      since: "2026-11-01T00:00:00.000Z",
    });
    const bad = await app.inject({ method: "GET", url: "/ledgerlines/window?limit=ten" });
    expect(bad.statusCode).toBe(400);
  });
});
