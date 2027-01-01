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

describe("the list's count strategy", () => {
  type Counted = { buckets: { value: string; count: number }[]; truncated: boolean };
  type Seen = Record<string, unknown> | undefined;

  /** Facets over a repository that answers `counted`; `seen()` is the request it was given. */
  async function askWith(
    counted: Record<string, Counted & { capped?: boolean }>,
    config: { countStrategy?: "capped" | "exact" | "none" | false } = {},
    query = "",
  ) {
    const repo = new Repository<Invoice>(Model);
    let seen: Seen;
    repo.facetCounts = async (req) => {
      seen = { ...req };
      return counted;
    };
    const instance = await boot(
      defineResource<Invoice>({
        name: "invoice",
        adapter: createMongooseAdapter({ model: Model, repository: repo }),
        tenantField: "organizationId",
        queryParser: new QueryParser({ allowedFilterFields: ["status", "type"] }),
        facets: { fields: ["status", "type"] },
        ...config,
        permissions: {
          list: allowPublic(),
          get: allowPublic(),
          create: allowPublic(),
          update: allowPublic(),
          delete: allowPublic(),
        },
      }),
    );
    const res = await instance.inject({
      url: `/invoices/facets?fields=status,type${query}`,
      headers: { "x-org": "org-a" },
    });
    await instance.close();
    expect(res.statusCode, res.body).toBe(200);
    return { res, seen: seen as Seen };
  }
  const exact = (count: number): Counted => ({
    buckets: [{ value: "x", count }],
    truncated: false,
  });

  it("names the capped facets, which are truncated too, and marks each of their counts a minimum", async () => {
    const { res } = await askWith({
      status: { ...exact(2000), truncated: true, capped: true },
      type: { ...exact(3), truncated: true },
    });
    expect(res.headers["x-facets-capped"]).toBe("status");
    expect(res.headers["x-facets-truncated"]).toBe("status,type");
    expect(res.json()).toEqual({
      status: [{ value: "x", count: 2000, atLeast: true }],
      type: [{ value: "x", count: 3 }],
    });
  });

  it("sends neither header when every count is exact, whether the kit says so or not", async () => {
    const { res } = await askWith({ status: { ...exact(1), capped: false }, type: exact(3) });
    expect(res.headers).not.toHaveProperty("x-facets-capped");
    expect(res.headers).not.toHaveProperty("x-facets-truncated");
  });

  it("asks for the list's strategy: capped unless the resource says otherwise", async () => {
    const counted = { status: exact(1), type: exact(1) };
    expect((await askWith(counted)).seen?.countStrategy).toBe("capped");
    expect((await askWith(counted, { countStrategy: "exact" })).seen?.countStrategy).toBe("exact");
    expect((await askWith(counted, { countStrategy: "none" })).seen?.countStrategy).toBe("none");
    expect((await askWith(counted, { countStrategy: false })).seen).not.toHaveProperty(
      "countStrategy",
    );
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
