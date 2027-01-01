/**
 * `cache` on an aggregation has one owner. A repository with the kit's `cachePlugin` gets the
 * declaration as `aggReq.cache` and arc stores nothing; without it the app's query cache serves it
 * (`aggregation-query-cache.test.ts` has the keying rules).
 */

import { cachePlugin, createMemoryCache, Repository } from "@classytic/mongokit";
import { createMongooseAdapter } from "@classytic/mongokit/adapter";
import type { FastifyInstance } from "fastify";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { defineAggregation } from "../../../src/core/aggregation/index.js";
import { BaseController } from "../../../src/core/BaseController.js";
import { defineResource } from "../../../src/core/defineResource.js";
import { createApp } from "../../../src/factory/createApp.js";
import { allowPublic } from "../../../src/permissions/index.js";
import {
  createMockModel,
  createMockRepository,
  setupTestDatabase,
  teardownTestDatabase,
} from "../../setup.js";

describe("aggregation cache — config-to-AggRequest translation", () => {
  let app: FastifyInstance;
  // biome-ignore lint/suspicious/noExplicitAny: stubbed for assertions
  let aggregateStub: any;

  beforeAll(async () => {
    await setupTestDatabase();

    const Model = createMockModel("OrderAggCacheBoundary");
    const repo = createMockRepository(Model) as Record<string, unknown>;
    aggregateStub = vi.fn().mockResolvedValue({ rows: [{ status: "delivered", count: 10 }] });
    repo.aggregate = aggregateStub;
    // The handle `cachePlugin` attaches; it makes the kit the owner of a declared `cache`.
    repo.cache = { invalidateByTags: vi.fn() };

    const resource = defineResource({
      name: "order",
      prefix: "/orders",
      adapter: createMongooseAdapter(Model, repo as never),
      controller: new BaseController(repo as never, {
        resourceName: "order",
        tenantField: false,
      }),
      permissions: {
        list: allowPublic(),
        get: allowPublic(),
        create: allowPublic(),
        update: allowPublic(),
        delete: allowPublic(),
      },
      aggregations: {
        cachedDefault: defineAggregation({
          groupBy: "status",
          measures: { count: "count" },
          permissions: allowPublic(),
          cache: { staleTime: 30, gcTime: 60 },
        }),
        cachedTagged: defineAggregation({
          groupBy: "status",
          measures: { count: "count" },
          permissions: allowPublic(),
          cache: {
            staleTime: 60,
            gcTime: 600,
            tags: ["orders", "pricing"],
            swr: false,
          },
        }),
        uncached: defineAggregation({
          groupBy: "status",
          measures: { count: "count" },
          permissions: allowPublic(),
        }),
        materialized: defineAggregation({
          measures: { count: "count" },
          permissions: allowPublic(),
          cache: { staleTime: 30 },
          materialized: async () => ({ rows: [{ count: 999 }] }),
        }),
      },
    });

    app = await createApp({
      preset: "testing",
      auth: false,
      logger: false,
      arcPlugins: { queryCache: true },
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

  it("declarative cache: { staleTime, gcTime } → req.cache forwarded to repo.aggregate", async () => {
    aggregateStub.mockClear();

    const res = await app.inject({
      method: "GET",
      url: "/orders/aggregations/cachedDefault?status=delivered",
    });

    expect(res.statusCode).toBe(200);
    expect(aggregateStub).toHaveBeenCalledTimes(1);
    const req = aggregateStub.mock.calls[0][0];
    expect(req.cache).toBeDefined();
    expect(req.cache.staleTime).toBe(30);
    expect(req.cache.gcTime).toBe(60);
    // arc defaults swr=true for aggregations (dashboards almost always benefit).
    expect(req.cache.swr).toBe(true);
  });

  it("tags + swr override flow through verbatim", async () => {
    aggregateStub.mockClear();

    await app.inject({
      method: "GET",
      url: "/orders/aggregations/cachedTagged",
    });

    const req = aggregateStub.mock.calls[0][0];
    expect(req.cache.staleTime).toBe(60);
    expect(req.cache.gcTime).toBe(600);
    expect(req.cache.tags).toEqual(["orders", "pricing"]);
    expect(req.cache.swr).toBe(false);
  });

  it("no cache config → no cache slot on req (kit plugin falls through)", async () => {
    aggregateStub.mockClear();

    await app.inject({
      method: "GET",
      url: "/orders/aggregations/uncached",
    });

    const req = aggregateStub.mock.calls[0][0];
    expect(req.cache).toBeUndefined();
  });

  it("materialized hook bypasses repo.aggregate entirely", async () => {
    aggregateStub.mockClear();

    const res = await app.inject({
      method: "GET",
      url: "/orders/aggregations/materialized",
    });

    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body).rows).toEqual([{ count: 999 }]);
    expect(aggregateStub).not.toHaveBeenCalled();
    expect(res.headers["x-aggregation-source"]).toBe("materialized");
  });

  it("sets no x-cache header: whether the kit answered from its cache is the kit's to say", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/orders/aggregations/cachedDefault",
    });
    expect(res.headers["x-cache"]).toBeUndefined();
  });
});

describe("aggregation cache against a real repository", () => {
  let app: FastifyInstance | undefined;
  beforeAll(async () => {
    await setupTestDatabase();
  });
  afterEach(async () => {
    await app?.close();
    app = undefined;
  });
  afterAll(async () => {
    await teardownTestDatabase();
  });

  async function boot(modelName: string, withKitCache: boolean) {
    const Model = createMockModel(modelName);
    await Model.deleteMany({});
    await Model.create([{ name: "a" }, { name: "b" }]);
    const repo = new Repository(
      Model,
      withKitCache ? [cachePlugin({ adapter: createMemoryCache() })] : [],
    );
    const resource = defineResource({
      name: "item",
      prefix: "/items",
      adapter: createMongooseAdapter(Model, repo as never),
      tenantField: false,
      permissions: {
        list: allowPublic(),
        get: allowPublic(),
        create: allowPublic(),
        update: allowPublic(),
        delete: allowPublic(),
      },
      aggregations: {
        total: defineAggregation({
          measures: { count: "count" },
          permissions: allowPublic(),
          cache: { staleTime: 60 },
        }),
      },
    });
    app = await createApp({
      preset: "testing",
      auth: false,
      logger: false,
      arcPlugins: { queryCache: true },
      plugins: async (f) => {
        await f.register(resource.toPlugin());
      },
    });
    await app.ready();
    const running = app;
    const driver = vi.spyOn(Model, "aggregate");
    const stored = vi.spyOn(running.queryCache, "set");
    const total = async () => {
      const res = await running.inject({ url: "/items/aggregations/total" });
      expect(res.statusCode).toBe(200);
      return { count: res.json().rows[0].count, status: res.headers["x-cache"] };
    };
    const create = async () => {
      const res = await running.inject({ method: "POST", url: "/items", payload: { name: "c" } });
      expect(res.statusCode).toBe(201);
    };
    return { total, create, driver, stored };
  }

  it("without the kit's plugin: one scan for two calls, and a new one after a write", async () => {
    const { total, create, driver } = await boot("AggQueryCacheOwner", false);
    expect(await total()).toEqual({ count: 2, status: "MISS" });
    expect(await total()).toEqual({ count: 2, status: "HIT" });
    expect(driver).toHaveBeenCalledTimes(1);
    await create();
    await vi.waitFor(async () => expect((await total()).count).toBe(3));
    expect(driver).toHaveBeenCalledTimes(2);
  });

  it("with the kit's plugin: the kit caches and arc stores nothing", async () => {
    const { total, driver, stored } = await boot("AggKitCacheOwner", true);
    expect(await total()).toEqual({ count: 2, status: undefined });
    expect(await total()).toEqual({ count: 2, status: undefined });
    expect(driver).toHaveBeenCalledTimes(1);
    expect(stored).not.toHaveBeenCalled();
  });
});
