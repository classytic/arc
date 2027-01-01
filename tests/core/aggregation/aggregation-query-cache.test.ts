/**
 * `cache` on an aggregation, served by the app's query cache: a `materialized` one, and any other whose
 * repository has no kit `cachePlugin`. Never shared between callers who may see different rows, and
 * refused at boot when nothing would serve it.
 */

import type { FastifyInstance, FastifyRequest } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryCacheStore } from "../../../src/cache/memory.js";
import { QueryCache } from "../../../src/cache/QueryCache.js";
import { executeAggregation } from "../../../src/core/aggregation/buildHandler.js";
import { defineAggregation } from "../../../src/core/aggregation/index.js";
import type { AggregationCacheConfig } from "../../../src/core/aggregation/types.js";
import { validateAggregations } from "../../../src/core/aggregation/validate.js";
import { defineResource } from "../../../src/core/defineResource.js";
import { createApp } from "../../../src/factory/createApp.js";
import { resourceToTools } from "../../../src/integrations/mcp/resourceToTools.js";
import { allow, allowPublic } from "../../../src/permissions/index.js";
import type { RequestScope } from "../../../src/scope/types.js";

const alice: RequestScope = {
  kind: "member",
  organizationId: "org-1",
  orgRoles: ["clerk"],
  userId: "alice",
};

type Hook = (ctx: { filter: unknown }) => Promise<{ rows: Record<string, unknown>[] }>;

describe("materialized aggregation cache", () => {
  let store: MemoryCacheStore;
  let queryCache: QueryCache;
  let hook: ReturnType<typeof vi.fn<Hook>>;

  beforeEach(() => {
    store = new MemoryCacheStore({ defaultTtlSeconds: 300 });
    queryCache = new QueryCache(store);
    let n = 0;
    hook = vi.fn<Hook>(async () => ({ rows: [{ count: ++n }] }));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await store.close();
  });

  interface Ask {
    scope?: RequestScope;
    user?: unknown;
    caller?: false;
    query?: Record<string, unknown>;
    policyFilter?: Record<string, unknown>;
    options?: Record<string, unknown>;
    cache?: AggregationCacheConfig;
    name?: string;
    resource?: string;
  }

  async function ask(a: Ask = {}) {
    const scope = a.scope ?? alice;
    const name = a.name ?? "sales";
    const [normalized] = validateAggregations("order", {
      [name]: defineAggregation({
        measures: { count: "count" },
        permissions: allowPublic(),
        cache: a.cache ?? { staleTime: 30, gcTime: 60 },
        materialized: hook as never,
      }),
    });
    if (!normalized) throw new Error("no aggregation");
    const org = "organizationId" in scope ? scope.organizationId : undefined;
    const result = await executeAggregation(
      normalized,
      {
        resourceName: a.resource ?? "order",
        repo: undefined,
        buildOptions: () => ({}),
        queryCache: () => queryCache,
      },
      {
        query: a.query ?? {},
        tenantOptions: {
          ...(org ? { organizationId: org } : {}),
          ...("userId" in scope && scope.userId ? { userId: scope.userId } : {}),
          requestId: Math.random().toString(36),
          ...a.options,
        },
        ...(a.policyFilter ? { policyFilter: a.policyFilter } : {}),
        ...(a.caller === false ? {} : { caller: { scope, user: a.user } }),
      },
    );
    const { rows } = result.body as { rows: Array<{ count: number }> };
    return { count: rows[0]?.count, status: result.headers?.["x-cache"] };
  }

  it("answers the second ask from the cache, whatever the request id", async () => {
    expect(await ask()).toEqual({ count: 1, status: "MISS" });
    expect(await ask()).toEqual({ count: 1, status: "HIT" });
    expect(hook).toHaveBeenCalledTimes(1);
  });

  it.each<[string, Ask]>([
    ["another user", { scope: { ...alice, userId: "bob" } as RequestScope }],
    ["another organization", { scope: { ...alice, organizationId: "org-2" } as RequestScope }],
    ["other roles", { scope: { ...alice, orgRoles: ["owner"] } as RequestScope }],
    ["another row policy", { policyFilter: { ownerId: "alice" } }],
    ["another filter", { query: { status: "paid" } }],
    ["another tenant option", { options: { branchId: "b-2" } }],
    ["another aggregation", { name: "refunds" }],
    ["another resource", { resource: "invoice" }],
  ])("does not share an entry with %s", async (_what, other) => {
    await ask();
    expect(await ask(other)).toEqual({ count: 2, status: "MISS" });
    expect(await ask()).toEqual({ count: 1, status: "HIT" });
    expect(await ask(other)).toEqual({ count: 2, status: "HIT" });
  });

  it("computes once when several ask at the same time", async () => {
    let release = (): void => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    hook.mockImplementation(async () => {
      await gate;
      return { rows: [{ count: 7 }] };
    });
    const asks = Promise.all([ask(), ask(), ask()]);
    await vi.waitFor(() => expect(hook).toHaveBeenCalled());
    release();
    expect((await asks).map((r) => r.count)).toEqual([7, 7, 7]);
    expect(hook).toHaveBeenCalledTimes(1);
  });

  it("serves stale rows and refreshes behind them; `swr: false` waits for new ones", async () => {
    const start = Date.now();
    let now = start;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    await ask();
    now = start + 40_000;
    expect(await ask()).toEqual({ count: 1, status: "STALE" });
    await vi.waitFor(async () => expect(await ask()).toEqual({ count: 2, status: "HIT" }));

    const strict = { name: "strict", cache: { staleTime: 30, gcTime: 60, swr: false } };
    await ask(strict);
    now += 40_000;
    expect(await ask(strict)).toEqual({ count: 4, status: "MISS" });
  });

  it("drops entries when the resource changes, and when a tag is bumped", async () => {
    const tagged = { cache: { staleTime: 30, tags: ["pricing"] } };
    await ask(tagged);
    await queryCache.bumpResourceVersion("order");
    expect(await ask(tagged)).toEqual({ count: 2, status: "MISS" });
    await queryCache.bumpTagVersion("pricing");
    expect(await ask(tagged)).toEqual({ count: 3, status: "MISS" });
    expect(await ask(tagged)).toEqual({ count: 3, status: "HIT" });
  });

  it("does not cache a failure", async () => {
    hook.mockRejectedValueOnce(new Error("rollup unavailable"));
    await expect(ask()).rejects.toThrow("rollup unavailable");
    expect(await ask()).toEqual({ count: 1, status: "MISS" });
  });

  it("does not cache for a caller it cannot tell from another", async () => {
    const nameless = { scope: { kind: "authenticated" } as RequestScope };
    expect(await ask(nameless)).toEqual({ count: 1, status: undefined });
    expect(await ask(nameless)).toEqual({ count: 2, status: undefined });
    expect(await ask({ caller: false })).toEqual({ count: 3, status: undefined });
  });

  it("an MCP tool reads and fills the same entries", async () => {
    const resource = defineResource({
      name: "order",
      crud: false,
      aggregations: {
        sales: defineAggregation({
          measures: { count: "count" },
          permissions: allowPublic(),
          cache: { staleTime: 30 },
          materialized: hook as never,
        }),
      },
    });
    const [tool] = resourceToTools(resource, { wiring: { queryCache } });
    const session = { userId: "alice", organizationId: "org-1", orgRoles: ["clerk"] };
    const call = () => tool?.handler({}, { session, log: async () => {}, extra: {} } as never);
    const first = await call();
    expect(first?.isError).toBeFalsy();
    expect(await call()).toEqual(first);
    expect(hook).toHaveBeenCalledTimes(1);
  });
});

describe("a refresh and a miss on the same key", () => {
  it("the miss waits for the running refresh and gets its value", async () => {
    const { CacheFlights } = await import("../../../src/cache/flights.js");
    const flights = new CacheFlights();
    flights.refresh("k", async () => "fresh");
    const other = vi.fn(async () => "second");
    expect(await flights.run("k", other)).toBe("fresh");
    expect(other).not.toHaveBeenCalled();
  });
});

describe("materialized aggregation cache in an app", () => {
  let app: FastifyInstance | undefined;
  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  const build = (
    aggregation: Record<string, unknown>,
    options: { queryCache?: boolean; repo?: unknown } = {},
  ) => {
    const resource = defineResource({
      name: "order",
      prefix: "/orders",
      crud: false,
      ...(options.repo
        ? { adapter: { type: "custom", name: "stub", repository: options.repo } as never }
        : {}),
      aggregations: {
        sales: defineAggregation({
          measures: { count: "count" },
          permissions: ({ request }: { request: FastifyRequest }) =>
            allow({ policy: { ownerId: request.headers["x-owner"] ?? "nobody" } }),
          cache: { staleTime: 30 },
          ...aggregation,
        } as never),
      },
    });
    return createApp({
      preset: "testing",
      auth: false,
      logger: false,
      ...(options.queryCache ? { arcPlugins: { queryCache: true } } : {}),
      plugins: async (f) => {
        await f.register(resource.toPlugin());
      },
    });
  };
  const boot = async (...args: Parameters<typeof build>) => {
    app = await build(...args);
    await app.ready();
    return app;
  };

  it("caches per row policy over HTTP, and a write to the resource drops the entries", async () => {
    const hook = vi.fn(async (ctx: { filter: unknown }) => ({ rows: [{ seen: ctx.filter }] }));
    const running = await boot({ materialized: hook }, { queryCache: true });
    const get = async (owner: string) => {
      const res = await running.inject({
        url: "/orders/aggregations/sales",
        headers: { "x-owner": owner },
      });
      expect(res.statusCode).toBe(200);
      return [res.headers["x-cache"], JSON.stringify(res.json().rows)];
    };
    const [miss, aRows] = await get("a");
    expect(miss).toBe("MISS");
    expect(await get("a")).toEqual(["HIT", aRows]);
    const [bStatus, bRows] = await get("b");
    expect(bStatus).toBe("MISS");
    expect(bRows).not.toBe(aRows);

    await running.events.publish("order.updated", { id: "1" });
    await vi.waitFor(async () => expect((await get("a"))[0]).toBe("MISS"));
  });

  it("refuses to boot without a query cache, naming the resource and the aggregation", async () => {
    await expect(boot({ materialized: async () => ({ rows: [] }) })).rejects.toThrow(
      /Resource "order" declares `cache`.*"sales" \(materialized\).*queryCache: true/s,
    );
  });

  it("any other aggregation boots with either cache; with neither the refusal names both", async () => {
    const repo = { aggregate: vi.fn(async () => ({ rows: [] })) };
    await expect(boot({}, { repo })).rejects.toThrow(
      /Resource "order" declares `cache`.*"sales" needs arc's query cache.*queryCache: true.*or the kit's cache.*cachePlugin/s,
    );
    await (await boot({}, { queryCache: true, repo })).close();
    const cached = { ...repo, cache: { invalidateByTags: async () => 0 } };
    await expect(boot({}, { repo: cached })).resolves.toBeDefined();
  });

  it("the kit's cache does not serve a `materialized` aggregation", async () => {
    const repo = { aggregate: vi.fn(), cache: { invalidateByTags: async () => 0 } };
    await expect(boot({ materialized: async () => ({ rows: [] }) }, { repo })).rejects.toThrow(
      /"sales" \(materialized\) needs arc's query cache/,
    );
  });

  it("an aggregation without `cache` boots with nothing wired", async () => {
    await expect(
      boot({ cache: undefined, materialized: async () => ({ rows: [] }) }),
    ).resolves.toBeDefined();
  });
});

describe("an aggregation the repository runs", () => {
  let store: MemoryCacheStore;
  let queryCache: QueryCache;
  let aggregate: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    store = new MemoryCacheStore({ defaultTtlSeconds: 300 });
    queryCache = new QueryCache(store);
    let n = 0;
    aggregate = vi.fn(async () => ({ rows: [{ status: "paid", count: ++n }] }));
  });
  afterEach(async () => {
    await store.close();
  });

  const definition = defineAggregation({
    groupBy: "status",
    measures: { count: "count" },
    sort: { count: -1 },
    defaultLimit: 10,
    permissions: allowPublic(),
    cache: { staleTime: 30, tags: ["orders"] },
  });

  async function ask(
    a: { query?: Record<string, unknown>; org?: string; repo?: object; policy?: object } = {},
  ) {
    const [normalized] = validateAggregations("order", { byStatus: definition });
    if (!normalized) throw new Error("no aggregation");
    const organizationId = a.org ?? "org-1";
    const result = await executeAggregation(
      normalized,
      {
        resourceName: "order",
        repo: a.repo ?? { aggregate },
        buildOptions: () => ({}),
        queryCache: () => queryCache,
      },
      {
        query: a.query ?? {},
        tenantOptions: { organizationId, userId: "alice", requestId: Math.random().toString(36) },
        ...(a.policy ? { policyFilter: a.policy as Record<string, unknown> } : {}),
        caller: { scope: { ...alice, organizationId } as RequestScope },
      },
    );
    const { rows } = result.body as { rows: Array<{ count: number }> };
    return { count: rows?.[0]?.count, status: result.headers?.["x-cache"] };
  }

  it("is computed once for equal asks, and the repository is not told to cache", async () => {
    expect(await ask()).toEqual({ count: 1, status: "MISS" });
    expect(await ask()).toEqual({ count: 1, status: "HIT" });
    expect(aggregate).toHaveBeenCalledTimes(1);
    expect(aggregate.mock.calls[0]?.[0]).not.toHaveProperty("cache");
  });

  it.each<[string, Parameters<typeof ask>[0]]>([
    ["another tenant", { org: "org-2" }],
    ["another filter", { query: { status: "paid" } }],
    ["another date range", { query: { createdAt: { gte: "2026-01-01", lt: "2026-02-01" } } }],
    ["another limit", { query: { limit: "5" } }],
    ["another row policy", { policy: { ownerId: "alice" } }],
  ])("is computed separately for %s", async (_what, other) => {
    await ask();
    expect(await ask(other)).toEqual({ count: 2, status: "MISS" });
    expect(await ask(other)).toEqual({ count: 2, status: "HIT" });
    expect(await ask()).toEqual({ count: 1, status: "HIT" });
  });

  it("does not cache an error", async () => {
    aggregate.mockRejectedValueOnce(new Error("timeout"));
    await ask().catch(() => undefined);
    expect(await ask()).toEqual({ count: 1, status: "MISS" });
  });

  it("over MCP reads the same entries as another call of the tool", async () => {
    const resource = defineResource({
      name: "order",
      crud: false,
      adapter: { type: "custom", name: "stub", repository: { aggregate } } as never,
      aggregations: { byStatus: definition },
    });
    const [tool] = resourceToTools(resource, { wiring: { queryCache } });
    const session = { userId: "alice", organizationId: "org-1", orgRoles: ["clerk"] };
    const call = () => tool?.handler({}, { session, log: async () => {}, extra: {} } as never);
    const first = await call();
    expect(first).not.toMatchObject({ isError: true });
    expect(await call()).toEqual(first);
    expect(aggregate).toHaveBeenCalledTimes(1);
  });
});
