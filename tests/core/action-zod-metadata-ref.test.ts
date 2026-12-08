/**
 * An action schema whose field is a Zod schema registered with `.meta({ id })` converts to a
 * `$ref`; the action body must carry the referenced definition so AJV compiles and validates it.
 */

import { createMongooseAdapter } from "@classytic/mongokit/adapter";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { BaseController } from "../../src/core/BaseController.js";
import { buildActionBodySchema } from "../../src/core/createActionRouter.js";
import { defineAction } from "../../src/core/defineAction.js";
import { defineResource } from "../../src/core/defineResource.js";
import { createApp } from "../../src/factory/createApp.js";
import { convertActionSchemaToZod } from "../../src/integrations/mcp/action-tools.js";
import { allowPublic } from "../../src/permissions/index.js";
import {
  createMockModel,
  createMockRepository,
  setupTestDatabase,
  teardownTestDatabase,
} from "../setup.js";

const Address = z.object({ city: z.string().min(2), zip: z.string() }).meta({ id: "ActAddress" });

const relocate = z.object({ to: Address, note: z.string().optional() });

describe("action schema with a registered Zod id", () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    await setupTestDatabase();
    const Model = createMockModel("ZodMetaRef_shipment");
    const repo = createMockRepository(Model);
    const resource = defineResource({
      name: "zod-meta-shipment",
      prefix: "/zod-meta-shipments",
      adapter: createMongooseAdapter(Model, repo),
      controller: new BaseController(repo, {
        resourceName: "zod-meta-shipment",
        tenantField: false,
      }),
      permissions: {
        list: allowPublic(),
        get: allowPublic(),
        create: allowPublic(),
        update: allowPublic(),
        delete: allowPublic(),
      },
      actions: {
        relocate: defineAction({
          schema: relocate,
          id: false,
          permissions: allowPublic(),
          handler: async (_id, data) => ({ to: data.to }),
        }),
      },
    });
    app = await createApp({
      preset: "testing",
      auth: false,
      logger: false,
      plugins: async (f) => {
        await f.register(resource.toPlugin());
      },
    });
    await app.ready();
  });

  afterAll(async () => {
    await app?.close();
    await teardownTestDatabase();
  });

  it("carries the definition at the body root", () => {
    const body = buildActionBodySchema(["relocate"], { relocate });
    expect(body.definitions).toMatchObject({ ActAddress: { type: "object" } });
  });

  it("accepts a body that matches the referenced schema", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/zod-meta-shipments/action",
      payload: { action: "relocate", to: { city: "Dhaka", zip: "1207" } },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().to).toEqual({ city: "Dhaka", zip: "1207" });
  });

  it("rejects a body the referenced schema refuses", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/zod-meta-shipments/action",
      payload: { action: "relocate", to: { city: "D" } },
    });
    expect(res.statusCode).toBe(400);
  });

  it("gives the MCP action tool an object field, not a string", () => {
    const shape = convertActionSchemaToZod(relocate);
    const to = shape.to;
    expect(to).toBeDefined();
    expect(
      z.object({ to: to as z.ZodType }).safeParse({ to: { city: "Dhaka", zip: "1" } }).success,
    ).toBe(true);
    expect(z.object({ to: to as z.ZodType }).safeParse({ to: "Dhaka" }).success).toBe(false);
  });
});
