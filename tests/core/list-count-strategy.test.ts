/**
 * An offset list page asks the repository for a capped count by default; `countStrategy` on the
 * resource picks another, `false` sends none (the kit's own default decides), keyset pages never
 * send one, and a custom controller receives the resource's choice through `configure`.
 */

import { QueryParser, Repository } from "@classytic/mongokit";
import { createMongooseAdapter } from "@classytic/mongokit/adapter";
import type { DataAdapter } from "@classytic/repo-core/adapter";
import type { FastifyInstance } from "fastify";
import mongoose from "mongoose";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { BaseController } from "../../src/core/BaseController.js";
import { defineResource } from "../../src/core/defineResource.js";
import { createApp } from "../../src/factory/createApp.js";
import { allowPublic } from "../../src/permissions/index.js";
import type { ResourceConfig } from "../../src/types/index.js";
import type { RepositoryLike } from "../../src/types/repository.js";
import { setupTestDatabase, teardownTestDatabase } from "../setup.js";

type Row = Record<string, unknown>;

/** A repository that records every `getAll` call and answers an empty offset page. */
function recordingRepo(): { repo: RepositoryLike<Row>; calls: Row[] } {
  const calls: Row[] = [];
  const repo = {
    getOne: async () => null,
    getAll: async (params: Row) => {
      calls.push(params);
      return {
        method: "offset",
        data: [],
        page: 1,
        limit: 20,
        total: 0,
        pages: 0,
        hasNext: false,
        hasPrev: false,
      };
    },
    create: async (d: unknown) => d,
    update: async () => null,
    delete: async () => false,
  } as unknown as RepositoryLike<Row>;
  return { repo, calls };
}

const apps: FastifyInstance[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.close();
});

async function listCalls(extra: Partial<ResourceConfig<Row>> = {}, qs = ""): Promise<Row[]> {
  const { repo, calls } = recordingRepo();
  const adapter: DataAdapter<Row> = { type: "custom", name: "recording", repository: repo };
  const resource = defineResource<Row>({
    name: "item",
    prefix: "/items",
    adapter,
    tenantField: false,
    defaultSort: false,
    permissions: { list: allowPublic() },
    crud: { list: true },
    ...extra,
  } as ResourceConfig<Row>);
  const app = await createApp({
    preset: "development",
    auth: false,
    logger: false,
    helmet: false,
    rateLimit: false,
    plugins: async (fastify) => {
      await fastify.register(resource.toPlugin());
    },
  });
  apps.push(app);
  const res = await app.inject({ method: "GET", url: `/items${qs}` });
  expect(res.statusCode).toBe(200);
  return calls;
}

describe("list countStrategy — what reaches the repository", () => {
  it("an offset page asks for a capped count when the resource names none", async () => {
    const calls = await listCalls();
    expect(calls).toHaveLength(1);
    expect(calls[0]?.countStrategy).toBe("capped");
  });

  it("a resource's explicit strategy replaces the default", async () => {
    expect((await listCalls({ countStrategy: "exact" }))[0]?.countStrategy).toBe("exact");
    expect((await listCalls({ countStrategy: "none" }))[0]?.countStrategy).toBe("none");
  });

  it("`false` sends no strategy, so the kit's own default decides", async () => {
    const calls = await listCalls({ countStrategy: false });
    expect(calls).toHaveLength(1);
    expect(calls[0]).not.toHaveProperty("countStrategy");
  });

  it("a keyset page sends no strategy", async () => {
    const calls = await listCalls({}, "?mode=keyset");
    expect(calls[0]?.mode).toBe("keyset");
    expect(calls[0]).not.toHaveProperty("countStrategy");
  });

  it("a custom controller receives the resource's strategy through configure", async () => {
    const { repo, calls } = recordingRepo();
    const controller = new BaseController<Row>(repo, { tenantField: false, defaultSort: false });
    const resource = defineResource<Row>({
      name: "thing",
      prefix: "/things",
      adapter: { type: "custom", name: "recording", repository: repo },
      controller,
      tenantField: false,
      countStrategy: "exact",
      permissions: { list: allowPublic() },
      crud: { list: true },
    } as ResourceConfig<Row>);
    const app = await createApp({
      preset: "development",
      auth: false,
      logger: false,
      helmet: false,
      rateLimit: false,
      plugins: async (fastify) => {
        await fastify.register(resource.toPlugin());
      },
    });
    apps.push(app);
    await app.inject({ method: "GET", url: "/things" });
    expect(calls[0]?.countStrategy).toBe("exact");
  });
});

describe("list countStrategy — over mongokit", () => {
  let Model: mongoose.Model<{ ref: string }>;

  beforeAll(async () => {
    await setupTestDatabase();
    Model =
      mongoose.models.CsRow ||
      mongoose.model("CsRow", new mongoose.Schema({ ref: String }, { timestamps: true }));
    await Model.deleteMany({});
    await Model.create(Array.from({ length: 23 }, (_, i) => ({ ref: `R-${i}` })));
  });

  afterAll(async () => {
    await teardownTestDatabase();
  });

  async function page(countStrategy?: "exact"): Promise<Row> {
    // A ceiling of 10 under 23 rows: the capped count stops there and says so.
    const repo = new Repository(Model, [], { defaultCountLimit: 10 });
    const resource = defineResource({
      name: countStrategy ? "exactrow" : "cappedrow",
      prefix: countStrategy ? "/exact-rows" : "/capped-rows",
      adapter: createMongooseAdapter({ model: Model, repository: repo }),
      queryParser: new QueryParser({ allowedFilterFields: ["ref"] }),
      tenantField: false,
      ...(countStrategy ? { countStrategy } : {}),
      permissions: { list: allowPublic() },
      crud: { list: true },
    });
    const app = await createApp({
      preset: "development",
      auth: false,
      logger: false,
      helmet: false,
      rateLimit: false,
      plugins: async (fastify) => {
        await fastify.register(resource.toPlugin());
      },
    });
    apps.push(app);
    const res = await app.inject({
      method: "GET",
      url: countStrategy ? "/exact-rows?limit=5" : "/capped-rows?limit=5",
    });
    expect(res.statusCode).toBe(200);
    return res.json() as Row;
  }

  it("the default stops the count at the kit's ceiling and marks the total as a floor", async () => {
    const body = await page();
    expect(body.method).toBe("offset");
    expect(body.total).toBe(10);
    expect(body.totalIsEstimate).toBe(true);
    expect(body.data).toHaveLength(5);
  });

  it("`countStrategy: 'exact'` counts every row", async () => {
    const body = await page("exact");
    expect(body.total).toBe(23);
    expect(body.totalIsEstimate).not.toBe(true);
  });
});
