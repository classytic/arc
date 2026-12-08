/**
 * `arc-describe/v2` is the one projection: for a resource with presets, actions, routes and
 * aggregations, `arc://schemas`, `arc://schemas/{name}` and the resource manifest are subsets of
 * it, and MCP `tools/list` names are exactly its operations marked `mcp: true`.
 */

import Fastify from "fastify";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { defineAggregation } from "../../src/core/aggregation/index.js";
import { defineResource } from "../../src/core/defineResource.js";
import { routeInput } from "../../src/core/routeInput.js";
import {
  DESCRIBE_SCHEMA,
  type DescribedOperation,
  describeResourceV2,
} from "../../src/integrations/mcp/describeV2.js";
import { registerSchemaResources } from "../../src/integrations/mcp/schemaResources.js";
import { createTestMcpClient } from "../../src/integrations/mcp/testing.js";
import { allowPublic, requireAuth, requireRoles } from "../../src/permissions/index.js";
import introspectionPlugin from "../../src/registry/introspectionPlugin.js";
import {
  buildResourceManifest,
  buildResourceManifestFromRegistry,
} from "../../src/registry/manifest.js";
import { ResourceRegistry } from "../../src/registry/ResourceRegistry.js";

function stubController() {
  const ok = vi.fn().mockResolvedValue({ data: null, status: 200 });
  return {
    list: ok,
    get: ok,
    create: ok,
    update: ok,
    delete: ok,
    getDeleted: ok,
    restore: ok,
    repository: {},
  };
}

function buildInvoice() {
  return defineResource({
    name: "invoice",
    prefix: "/invoices",
    skipValidation: true,
    controller: stubController() as never,
    tenantField: false,
    updateMethod: "both",
    concurrency: {},
    facets: { fields: ["number"] },
    presets: ["softDelete"],
    permissions: {
      list: allowPublic(),
      get: requireAuth(),
      create: requireRoles(["clerk"]),
      update: requireRoles(["clerk"]),
      delete: requireRoles(["admin"]),
    },
    schemaOptions: {
      fieldRules: {
        number: { type: "string", required: true },
        total: { type: "number" },
        branchId: { type: "string", systemManaged: true },
        secret: { type: "string", hidden: true },
      },
      filterableFields: ["number"],
    },
    routes: [
      {
        method: "POST",
        path: "/:id/send",
        operation: "send",
        permissions: requireRoles(["clerk"]),
        ...routeInput({ body: z.strictObject({ to: z.string() }) }),
        config: { idempotency: { required: false } },
        handler: async () => ({ data: { sent: true } }),
      },
      {
        method: "GET",
        path: "/export.csv",
        permissions: requireRoles(["admin"]),
        rawHandler: async (_q, reply) => reply.send(""),
      },
    ],
    actions: {
      approve: {
        handler: vi.fn().mockResolvedValue({ ok: true }),
        permissions: requireRoles(["manager"]),
        schema: z.strictObject({ note: z.string().optional() }),
      },
      internalRecalc: {
        handler: vi.fn().mockResolvedValue({ ok: true }),
        permissions: requireRoles(["admin"]),
        mcp: false,
      },
    },
    aggregations: {
      totalsByStatus: defineAggregation({
        groupBy: "status",
        measures: { total: "sum:total" },
        permissions: requireRoles(["admin"]),
      }),
    },
  });
}

/** Plain JSON, as a client reads it. */
function json<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

/** Every key of `part` equals the same key of `whole`. */
function expectSubset(part: object, whole: object): void {
  const wholeKeys = new Map<string, unknown>(Object.entries(whole));
  for (const [key, value] of Object.entries(part)) {
    expect(wholeKeys.has(key), `describe has no '${key}'`).toBe(true);
    expect(value, key).toEqual(wholeKeys.get(key));
  }
}

async function readSchemaResources(resource: ReturnType<typeof buildInvoice>) {
  const handlers = new Map<string, () => Promise<{ contents: Array<{ text: string }> }>>();
  const fakeServer = {
    registerResource: (
      _name: string,
      uri: string,
      _meta: unknown,
      cb: () => Promise<{ contents: Array<{ text: string }> }>,
    ) => handlers.set(uri, cb),
  };
  registerSchemaResources(fakeServer, [resource], undefined, { current: null });
  const read = async (uri: string) => {
    const handler = handlers.get(uri);
    if (!handler) throw new Error(`no resource ${uri}`);
    return JSON.parse((await handler()).contents[0]?.text ?? "null");
  };
  return { overview: await read("arc://schemas"), detail: await read("arc://schemas/invoice") };
}

describe("arc-describe/v2 parity", () => {
  const resource = buildInvoice();
  const described = json(describeResourceV2(resource));
  const byId = new Map(described.operations.map((op) => [op.id, op]));

  it("describes every kind of operation, with its transports", () => {
    expect([...byId.keys()].sort()).toEqual(
      [
        "list",
        "get",
        "create",
        "update",
        "delete",
        "route:POST /:id/send",
        "route:GET /export.csv",
        "route:GET /deleted",
        "route:POST /:id/restore",
        "action:approve",
        "action:internalRecalc",
        "aggregation:totalsByStatus",
      ].sort(),
    );
    expect(byId.get("route:GET /export.csv")?.transports).toEqual({ http: true, mcp: false });
    expect(byId.get("action:internalRecalc")?.transports).toEqual({ http: true, mcp: false });
    expect(byId.get("action:approve")).toMatchObject({
      transports: { http: true, mcp: true },
      tool: "invoice_approve",
      permission: { type: "requireRoles", roles: ["manager"] },
      http: { method: "POST", path: "/invoices/:id/action" },
    });
    expect(byId.get("route:POST /:id/send")?.idempotency).toEqual({ required: false });
    expect(byId.get("route:POST /:id/send")?.errors).toEqual(
      expect.arrayContaining(["arc.forbidden", "arc.validation_error", "arc.not_found"]),
    );
    const sendInput = byId.get("route:POST /:id/send")?.input as {
      properties: Record<string, unknown>;
    };
    expect(Object.keys(sendInput.properties)).toEqual(expect.arrayContaining(["id", "to"]));
    expect(Object.keys(sendInput.properties)).not.toContain("_idempotencyKey");
  });

  it("hides hidden and systemManaged field rules from the projection", () => {
    expect(Object.keys(described.fieldRules).sort()).toEqual(["number", "total"]);
  });

  it("MCP tools/list names equal the operations marked mcp: true, for a caller every gate admits", async () => {
    const client = await createTestMcpClient({
      pluginOptions: { resources: [resource] },
      auth: { userId: "u1", roles: ["clerk", "admin", "manager"] },
    });
    try {
      const listed = (await client.listTools()).map((t) => t.name).sort();
      const marked = described.operations
        .filter((op) => op.transports.mcp)
        .map((op) => op.tool)
        .sort();
      expect(listed.length).toBeGreaterThan(5);
      expect(listed).toEqual(marked);
    } finally {
      await client.close();
    }
  });

  it("arc://schemas/{name} is a subset of describe; its operations are describe's mcp operations", async () => {
    const { detail } = await readSchemaResources(resource);
    expect(detail.$schema).toBe(DESCRIBE_SCHEMA);
    const {
      $schema: _s,
      callable,
      operations,
      ...rest
    } = detail as {
      $schema: string;
      callable: Record<string, unknown>;
      operations: DescribedOperation[];
    } & Record<string, unknown>;
    expectSubset(rest, described);
    expect(operations).toEqual(described.operations.filter((op) => op.transports.mcp));
    expect(Object.keys(callable).sort()).toEqual(operations.map((op) => op.id).sort());
  });

  it("arc://schemas lists each resource as a subset of describe", async () => {
    const { overview } = await readSchemaResources(resource);
    const [entry] = overview.resources as Array<Record<string, unknown>>;
    const { operations, ...rest } = entry as { operations: string[] } & Record<string, unknown>;
    expectSubset(rest, described);
    expect(operations).toEqual(
      described.operations.filter((op) => op.transports.mcp).map((op) => op.id),
    );
  });

  it("the resource manifest names only what describe describes, over HTTP", () => {
    const manifest = buildResourceManifest(resource);
    const http = described.operations.filter((op) => op.transports.http);
    expect([...manifest.crudOps].sort()).toEqual(
      http
        .filter((op) => op.kind === "crud")
        .map((op) => op.name)
        .sort(),
    );
    for (const a of manifest.actions) {
      expect(byId.get(`action:${a.name}`)?.http?.path).toBe(`${manifest.prefix}${a.mount}`);
    }
    for (const g of manifest.aggregations) {
      expect(byId.get(`aggregation:${g.name}`)?.http?.path).toBe(g.path);
    }
    for (const r of manifest.customRoutes) {
      const op = http.find((o) => o.kind === "route" && o.http?.path === r.path);
      expect(op?.http?.method, r.path).toBe(r.method);
    }
    expectSubset(
      {
        name: manifest.name,
        displayName: manifest.displayName,
        prefix: manifest.prefix,
        idField: manifest.idField,
        updateMethod: manifest.updateMethod,
        versionField: manifest.versionField,
      },
      described,
    );
    expect(manifest.tenantField).toEqual(described.tenancy.tenantField);
  });

  function registered() {
    const registry = new ResourceRegistry();
    registry.register(resource, { module: "billing" });
    const entry = registry.get("invoice");
    if (!entry) throw new Error("not registered");
    return { registry, entry };
  }

  it("the registry-derived manifest is the same view of describe as the definition's", () => {
    const { entry } = registered();
    expect(json(buildResourceManifestFromRegistry(entry))).toEqual(
      json(buildResourceManifest(resource)),
    );
  });

  it("registry routes and introspection are views of describe", () => {
    const { registry, entry } = registered();
    const withModule = json(describeResourceV2(resource, { module: "billing" }));
    expect(
      registry.enumerateRoutes(entry).map((r) => `${r.method} ${r.path} ${r.operation}`),
    ).toEqual(withModule.routes.map((r) => `${r.method} ${r.path} ${r.operation}`));
    expect(withModule.routes.map((r) => `${r.method} ${r.path}`)).toEqual(
      expect.arrayContaining(["PUT /invoices/:id", "PATCH /invoices/:id", "GET /invoices/facets"]),
    );
    const [intro] = json(registry.getIntrospection()).resources;
    expectSubset(intro ?? {}, withModule);
  });

  it("GET /_resources and /_resources/:name answer with subsets of describe", async () => {
    const { registry } = registered();
    const withModule = json(describeResourceV2(resource, { module: "billing" }));
    const app = Fastify({ logger: false });
    app.decorate("arc", { registry });
    await app.register(introspectionPlugin, { authRoles: [] });
    try {
      const one = await app.inject({ method: "GET", url: "/_resources/invoice" });
      expect(one.statusCode).toBe(200);
      expectSubset(one.json(), withModule);
      const all = await app.inject({ method: "GET", url: "/_resources" });
      const [listed] = all.json().resources as object[];
      expectSubset(listed ?? {}, withModule);
    } finally {
      await app.close();
    }
  });
});
