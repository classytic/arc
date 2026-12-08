/**
 * `defineResource({ facets })` → `GET /<resource>/facets`: counts per value under the list's
 * own filter compilation (parser allow-list), tenant scope and search; each field's own filter
 * excluded, every other one applied; undeclared fields refused with a closed code; buckets capped.
 */

import { QueryParser, Repository } from "@classytic/mongokit";
import { createMongooseAdapter } from "@classytic/mongokit/adapter";
import Fastify, { type FastifyInstance } from "fastify";
import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose, { Schema } from "mongoose";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { arcCorePlugin } from "../../src/core/arcCorePlugin.js";
import { defineResource } from "../../src/index.js";
import { allowPublic, buildRouteManifest } from "../../src/permissions/index.js";
import { errorHandlerPlugin } from "../../src/plugins/errorHandler.js";
import { ResourceRegistry } from "../../src/registry/ResourceRegistry.js";

interface Invoice {
  number: string;
  status: string;
  type: string;
  organizationId: string;
  secret?: string;
}

let mongoServer: MongoMemoryServer;
let Model: mongoose.Model<Invoice>;
let app: FastifyInstance;

async function memberScope(request: {
  headers: Record<string, string | string[] | undefined>;
  user?: unknown;
  scope?: unknown;
}): Promise<void> {
  const orgId = request.headers["x-org"];
  if (typeof orgId !== "string") return;
  request.user = { id: "u1", roles: ["member"] };
  request.scope = {
    kind: "member",
    userId: "u1",
    userRoles: ["member"],
    organizationId: orgId,
    orgRoles: ["member"],
  };
}

function invoiceResource(
  facets: { fields: string[]; maxBuckets?: number },
  filterFields?: string[],
) {
  const repo = new Repository<Invoice>(
    Model,
    [],
    {},
    { searchMode: "regex", searchFields: ["number"] },
  );
  return defineResource<Invoice>({
    name: "invoice",
    adapter: createMongooseAdapter({ model: Model, repository: repo }),
    tenantField: "organizationId",
    queryParser: new QueryParser({
      allowedFilterFields: filterFields ?? ["status", "type", "number"],
    }),
    schemaOptions: { fieldRules: { secret: { hidden: true } } },
    facets,
    permissions: {
      list: allowPublic(),
      get: allowPublic(),
      create: allowPublic(),
      update: allowPublic(),
      delete: allowPublic(),
    },
  });
}

async function boot(resource: ReturnType<typeof invoiceResource>): Promise<FastifyInstance> {
  const instance = Fastify({ logger: false });
  instance.addHook("onRequest", memberScope);
  await instance.register(errorHandlerPlugin);
  await instance.register(arcCorePlugin);
  await instance.register(resource.toPlugin());
  await instance.ready();
  return instance;
}

const get = (url: string, org = "org-a") =>
  app.inject({ method: "GET", url, headers: { "x-org": org } });

beforeAll(async () => {
  mongoServer = await MongoMemoryServer.create();
  await mongoose.connect(mongoServer.getUri());
  Model = mongoose.model<Invoice>(
    "FacetsInvoice",
    new Schema<Invoice>(
      { number: String, status: String, type: String, organizationId: String, secret: String },
      { timestamps: true },
    ),
  );
  const row = (number: string, status: string, type: string, organizationId = "org-a") => ({
    number,
    status,
    type,
    organizationId,
  });
  await Model.insertMany([
    row("INV-1", "posted", "sale"),
    row("INV-2", "posted", "sale"),
    row("INV-3", "posted", "credit"),
    row("INV-4", "draft", "sale"),
    row("INV-5", "paid", "sale"),
    row("BIL-6", "paid", "credit"),
    row("INV-7", "posted", "sale", "org-b"),
    row("INV-8", "void", "sale", "org-b"),
  ]);
  app = await boot(invoiceResource({ fields: ["status", "type"], maxBuckets: 10 }));
}, 60_000);

afterAll(async () => {
  await app?.close();
  await mongoose.disconnect();
  await mongoServer.stop();
});

const total = async (query: string) => {
  const res = await get(`/invoices?${query}${query ? "&" : ""}limit=1`);
  expect(res.statusCode, res.body).toBe(200);
  return res.json().total as number;
};

describe("GET /facets", () => {
  it("counts per value within the caller's tenant, most rows first", async () => {
    const res = await get("/invoices/facets?fields=status,type");
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({
      status: [
        { value: "posted", count: 3 },
        { value: "paid", count: 2 },
        { value: "draft", count: 1 },
      ],
      type: [
        { value: "sale", count: 4 },
        { value: "credit", count: 2 },
      ],
    });
    expect((await get("/invoices/facets?fields=status", "org-b")).json().status).toEqual([
      { value: "posted", count: 1 },
      { value: "void", count: 1 },
    ]);
  });

  it("drops each field's own filter and applies the others", async () => {
    const res = await get("/invoices/facets?fields=status,type&status=posted&type=sale");
    expect(res.statusCode, res.body).toBe(200);
    // status counts ignore status=posted but keep type=sale
    expect(res.json().status).toEqual([
      { value: "posted", count: 2 },
      { value: "draft", count: 1 },
      { value: "paid", count: 1 },
    ]);
    // type counts ignore type=sale but keep status=posted
    expect(res.json().type).toEqual([
      { value: "sale", count: 2 },
      { value: "credit", count: 1 },
    ]);
  });

  it("each bucket equals the list total for that value under the other filters", async () => {
    const res = await get("/invoices/facets?fields=status&type=sale");
    for (const bucket of res.json().status as { value: string; count: number }[]) {
      expect(bucket.count).toBe(await total(`type=sale&status=${bucket.value}`));
    }
  });

  it("applies the list's search", async () => {
    const res = await get("/invoices/facets?fields=status&search=BIL");
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().status).toEqual([{ value: "paid", count: 1 }]);
  });

  it("refuses an undeclared field with a closed code", async () => {
    const res = await get("/invoices/facets?fields=status,number");
    expect(res.statusCode).toBe(400);
    expect(res.json().code).toBe("arc.facets.field_not_allowed");
  });

  it("refuses a request naming no field", async () => {
    const res = await get("/invoices/facets?fields=");
    expect(res.statusCode).toBe(400);
    expect(res.json().code).toBe("arc.facets.fields_required");
  });

  it("refuses a filter the list parser refuses", async () => {
    const res = await get("/invoices/facets?fields=status&secret=x");
    expect(res.statusCode).toBe(400);
  });

  it("caps the buckets and names the capped fields in a header", async () => {
    const capped = await boot(invoiceResource({ fields: ["status"], maxBuckets: 2 }));
    const res = await capped.inject({
      method: "GET",
      url: "/invoices/facets?fields=status",
      headers: { "x-org": "org-a" },
    });
    expect(res.json().status).toHaveLength(2);
    expect(res.headers["x-facets-truncated"]).toBe("status");
    await capped.close();
  });
});

describe("boot", () => {
  it("refuses a facet field the list cannot filter on", async () => {
    await expect(boot(invoiceResource({ fields: ["status"] }, ["type"]))).rejects.toThrow(
      /not in the list parser's allowedFilterFields/,
    );
  });

  it("refuses a hidden facet field", async () => {
    await expect(
      boot(invoiceResource({ fields: ["secret"] }, ["secret", "status"])),
    ).rejects.toThrow(/"secret" is hidden/);
  });

  it("refuses an out-of-range bucket cap", async () => {
    await expect(boot(invoiceResource({ fields: ["status"], maxBuckets: 0 }))).rejects.toThrow(
      /maxBuckets/,
    );
  });
});

describe("registry", () => {
  it("lists GET /facets with the routes it mounts, so a route manifest never misses it", () => {
    const registry = new ResourceRegistry();
    registry.register(invoiceResource({ fields: ["status"] }));
    const manifest = buildRouteManifest(registry);
    expect(manifest).toContain("GET /invoices/facets");
    expect(manifest).toContain("GET /invoices");
  });
});
