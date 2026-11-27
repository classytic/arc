import { describe, expect, it, vi } from "vitest";
import type { ResourceDefinition } from "../../../src/core/defineResource.js";
import { resourceToTools } from "../../../src/integrations/mcp/resourceToTools.js";
import { toolInputShape } from "../../../src/integrations/mcp/route-input-schema.js";

import { allowPublic } from "../../../src/permissions/index.js";

const PUBLIC_CRUD = {
  list: allowPublic(),
  get: allowPublic(),
  create: allowPublic(),
  update: allowPublic(),
  delete: allowPublic(),
};

function mockResource(overrides?: Partial<ResourceDefinition>): ResourceDefinition {
  return {
    name: "product",
    displayName: "Product",
    tag: "Product",
    prefix: "/products",
    controller: {
      list: vi.fn().mockResolvedValue({ success: true, data: [] }),
      get: vi.fn().mockResolvedValue({ success: true, data: { _id: "1" } }),
      create: vi.fn().mockResolvedValue({ success: true, data: { _id: "2" } }),
      update: vi.fn().mockResolvedValue({ success: true, data: { _id: "1" } }),
      delete: vi.fn().mockResolvedValue({ success: true }),
    },
    schemaOptions: {
      fieldRules: {
        name: { type: "string", required: true },
        price: { type: "number", required: true, min: 0 },
        category: { type: "string", enum: ["a", "b"] },
      },
      filterableFields: ["category"],
      hiddenFields: [],
      readonlyFields: [],
    },
    // Every slot gated: MCP mounts no tool for an ungated one.
    permissions: PUBLIC_CRUD,
    routes: [],
    middlewares: {},
    disableDefaultRoutes: false,
    disabledRoutes: [],
    customSchemas: {},
    events: {},
    _appliedPresets: [],
    _pendingHooks: [],
    ...overrides,
  } as unknown as ResourceDefinition;
}

describe("resourceToTools", () => {
  it("generates 5 CRUD tools by default", () => {
    const tools = resourceToTools(mockResource());
    expect(tools).toHaveLength(5);
    expect(tools.map((t) => t.name)).toEqual([
      "list_products",
      "get_product",
      "create_product",
      "update_product",
      "delete_product",
    ]);
  });

  it("sets correct annotations", () => {
    const tools = resourceToTools(mockResource());
    const byName = Object.fromEntries(tools.map((t) => [t.name, t]));

    // Every hint explicit: the spec defaults (destructive, open-world) are the
    // cautious ones, so an omitted hint reads as "may destroy, may reach out".
    expect(byName.list_products.annotations).toEqual({ readOnlyHint: true, openWorldHint: false });
    expect(byName.get_product.annotations).toEqual({ readOnlyHint: true, openWorldHint: false });
    expect(byName.create_product.annotations).toEqual({
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    });
    expect(byName.update_product.annotations).toEqual({
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    });
    expect(byName.delete_product.annotations).toEqual({
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    });
  });

  it("derives custom-route annotations from the HTTP method; an author's own hints win", () => {
    const route = (method: string, operation: string, extra: Record<string, unknown> = {}) =>
      ({
        method,
        path: `/${operation}`,
        rawHandler: () => {},
        mcpHandler: vi.fn(),
        permissions: () => ({ allowed: true }),
        operation,
        ...extra,
      }) as any;
    const tools = resourceToTools(
      mockResource({
        routes: [
          route("GET", "stats"),
          route("PUT", "replace"),
          route("DELETE", "purge"),
          route("POST", "sync"),
          route("PATCH", "touch"),
          route("POST", "preview", { mcp: { annotations: { readOnlyHint: true } } }),
        ],
      }),
    );
    const hints = (name: string) => tools.find((t) => t.name === name)?.annotations;

    expect(hints("stats_product")).toEqual({ readOnlyHint: true });
    for (const name of ["replace_product", "purge_product"]) {
      expect(hints(name)).toEqual({
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
      });
    }
    for (const name of ["sync_product", "touch_product"]) {
      expect(hints(name)).toEqual({
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
      });
    }
    // openWorldHint stays unset on routes — a handler may call anything.
    expect(hints("sync_product")).not.toHaveProperty("openWorldHint");
    expect(hints("preview_product")).toEqual({ readOnlyHint: true });
  });

  it("skips disabled routes", () => {
    const tools = resourceToTools(mockResource({ disabledRoutes: ["delete" as any] }));
    expect(tools.map((t) => t.name)).not.toContain("delete_product");
    expect(tools).toHaveLength(4);
  });

  it("respects config.operations filter", () => {
    const tools = resourceToTools(mockResource(), { operations: ["list", "get"] });
    expect(tools.map((t) => t.name)).toEqual(["list_products", "get_product"]);
  });

  it("applies tool name prefix", () => {
    const tools = resourceToTools(mockResource(), { toolNamePrefix: "crm" });
    expect(tools[0].name).toBe("crm_list_products");
    expect(tools[1].name).toBe("crm_get_product");
  });

  it("returns empty array if no controller and no adapter", () => {
    const tools = resourceToTools(mockResource({ controller: undefined, adapter: undefined }));
    expect(tools).toEqual([]);
  });

  it("mentions soft delete in delete tool description", () => {
    const tools = resourceToTools(mockResource({ _appliedPresets: ["softDelete"] } as any));
    const deleteTool = tools.find((t) => t.name === "delete_product");
    expect(deleteTool?.description).toContain("soft delete");
  });

  it("respects config.descriptions override", () => {
    const tools = resourceToTools(mockResource(), {
      descriptions: { list: "Browse all items" },
    });
    expect(tools[0].description).toBe("Browse all items");
  });

  it("supports a function-form description override that receives the auto-derived default", () => {
    // The mentora review flagged that authors who want to extend the auto
    // CRUD description (e.g. append a behavior note) had to either replace
    // the whole string and lose Arc's auto-filterable-fields blurb, or
    // copy-paste the rendering logic. Function form fixes that: the meta
    // object carries Arc's pre-rendered default plus the same filterable /
    // sortable inputs `defaultCrudDescription()` consumed.
    const tools = resourceToTools(mockResource(), {
      descriptions: {
        list: (meta) => `${meta.defaultDescription} Prefer category=a for tests.`,
      },
    });
    expect(tools[0].description).toContain("List products with optional filters and pagination.");
    expect(tools[0].description).toContain("Filterable fields: category.");
    expect(tools[0].description.endsWith("Prefer category=a for tests.")).toBe(true);
  });

  // ============================================================================
  // Bug fix: disableDefaultRoutes should NOT block MCP tools
  // ============================================================================

  describe("disableDefaultRoutes (bug fix)", () => {
    it("generates MCP tools even with disableDefaultRoutes: true", () => {
      const tools = resourceToTools(mockResource({ disableDefaultRoutes: true }));
      expect(tools).toHaveLength(5);
      expect(tools.map((t) => t.name)).toEqual([
        "list_products",
        "get_product",
        "create_product",
        "update_product",
        "delete_product",
      ]);
    });

    it("still respects disabledRoutes with disableDefaultRoutes: true", () => {
      const tools = resourceToTools(
        mockResource({ disableDefaultRoutes: true, disabledRoutes: ["delete" as any] }),
      );
      expect(tools).toHaveLength(4);
      expect(tools.map((t) => t.name)).not.toContain("delete_product");
    });
  });

  // ============================================================================
  // Auto-create controller from adapter
  // ============================================================================

  describe("auto-create controller from adapter", () => {
    it("creates controller from adapter when controller is missing", () => {
      const mockAdapter = {
        repository: {
          find: vi.fn(),
          findById: vi.fn(),
          create: vi.fn(),
          updateById: vi.fn(),
          deleteById: vi.fn(),
        },
        type: "mongoose" as const,
        name: "product",
      };
      const tools = resourceToTools(
        mockResource({ controller: undefined, adapter: mockAdapter as any }),
      );
      // BaseController is auto-created — tools should be generated
      expect(tools.length).toBeGreaterThan(0);
      expect(tools.map((t) => t.name)).toContain("list_products");
    });
  });

  // ============================================================================
  // Per-operation name overrides
  // ============================================================================

  describe("per-operation name overrides", () => {
    it("supports names config to override specific tool names", () => {
      const tools = resourceToTools(mockResource(), {
        names: { get: "get_product_by_id" },
      });
      expect(tools.find((t) => t.name === "get_product_by_id")).toBeDefined();
      expect(tools.find((t) => t.name === "get_product")).toBeUndefined();
    });

    it("uses default names for operations not in names config", () => {
      const tools = resourceToTools(mockResource(), {
        names: { get: "get_product_by_id" },
      });
      expect(tools.find((t) => t.name === "list_products")).toBeDefined();
      expect(tools.find((t) => t.name === "create_product")).toBeDefined();
    });

    it("combines prefix with names (names takes priority)", () => {
      const tools = resourceToTools(mockResource(), {
        toolNamePrefix: "crm",
        names: { get: "fetch_product" },
      });
      // Named op uses exact name, not prefixed
      expect(tools.find((t) => t.name === "fetch_product")).toBeDefined();
      // Other ops use prefix
      expect(tools.find((t) => t.name === "crm_list_products")).toBeDefined();
    });
  });

  // ============================================================================
  // Auto-derive filterableFields from QueryParser
  // ============================================================================

  describe("auto-derive filterableFields", () => {
    it("uses queryParser.allowedFilterFields when schemaOptions.filterableFields is not set", () => {
      const resource = mockResource({
        schemaOptions: {
          fieldRules: {
            name: { type: "string", required: true },
            status: { type: "string", enum: ["active", "inactive"] },
            companyId: { type: "string" },
          },
          hiddenFields: [],
          readonlyFields: [],
          // No filterableFields set
        },
        queryParser: {
          allowedFilterFields: ["status", "companyId"],
        },
      } as any);

      const tools = resourceToTools(resource);
      const listTool = tools.find((t) => t.name === "list_products")!;

      // Should have status and companyId from queryParser, plus pagination fields
      expect(toolInputShape(listTool.inputSchema)).toHaveProperty("status");
      expect(toolInputShape(listTool.inputSchema)).toHaveProperty("companyId");
      expect(toolInputShape(listTool.inputSchema)).toHaveProperty("page");
    });

    it("prefers explicit filterableFields over queryParser.allowedFilterFields", () => {
      const resource = mockResource({
        schemaOptions: {
          fieldRules: {
            name: { type: "string", required: true },
            status: { type: "string" },
            companyId: { type: "string" },
          },
          filterableFields: ["status"], // Explicit
          hiddenFields: [],
          readonlyFields: [],
        },
        queryParser: {
          allowedFilterFields: ["status", "companyId"], // Would add companyId
        },
      } as any);

      const tools = resourceToTools(resource);
      const listTool = tools.find((t) => t.name === "list_products")!;

      // Should only have status (from explicit filterableFields), not companyId
      expect(toolInputShape(listTool.inputSchema)).toHaveProperty("status");
      expect(toolInputShape(listTool.inputSchema)).not.toHaveProperty("companyId");
    });
  });

  // ============================================================================
  // mcpHandler on additional routes
  // ============================================================================

  describe("mcpHandler on additional routes", () => {
    it("picks up mcpHandler from rawHandler routes", async () => {
      const mcpHandler = vi.fn().mockResolvedValue({
        content: [{ type: "text", text: '{"count": 42}' }],
      });

      const tools = resourceToTools(
        mockResource({
          routes: [
            {
              method: "GET",
              path: "/stats",
              rawHandler: () => {},
              permissions: () => true,
              operation: "stats",
              summary: "Get product stats",
              mcpHandler,
            } as any,
          ],
        }),
      );

      const statsTool = tools.find((t) => t.name === "stats_product");
      expect(statsTool).toBeDefined();
      expect(statsTool?.description).toBe("Get product stats");

      const result = await statsTool?.handler(
        { filter: "active" },
        { session: null, log: vi.fn().mockResolvedValue(undefined), extra: {} },
      );
      expect(result.isError).toBeFalsy();
      expect(mcpHandler).toHaveBeenCalledWith(
        { filter: "active" },
        expect.objectContaining({ session: null }),
      );
    });

    it("runs the route's permission gate before mcpHandler", async () => {
      const mcpHandler = vi.fn().mockResolvedValue({ content: [{ type: "text", text: "{}" }] });
      const tools = resourceToTools(
        mockResource({
          routes: [
            {
              method: "GET",
              path: "/stats",
              rawHandler: () => {},
              permissions: () => ({ effect: "deny", reason: "admins only" }),
              operation: "stats",
              mcpHandler,
            } as any,
          ],
        }),
      );
      const result = await tools
        .find((t) => t.name === "stats_product")
        ?.handler({}, { session: { userId: "u1" }, log: vi.fn(), extra: {} } as any);
      expect(result?.isError).toBe(true);
      expect(result?.structuredContent).toMatchObject({ code: "arc.forbidden", status: 403 });
      expect(mcpHandler).not.toHaveBeenCalled();
    });

    it("ignores rawHandler routes without mcpHandler", () => {
      const tools = resourceToTools(
        mockResource({
          routes: [
            {
              method: "GET",
              path: "/stats",
              rawHandler: () => {},
              permissions: () => ({ allowed: true }),
            } as any,
          ],
        }),
      );
      // Should only have 5 CRUD tools, not the stats route
      expect(tools).toHaveLength(5);
    });
  });

  // ============================================================================
  // Tool handlers
  // ============================================================================

  // ============================================================================
  // Permission filters carried into _policyFilters (bug fix)
  // ============================================================================

  describe("permission filters → _policyFilters", () => {
    it("passes AuthorizationDecision.filters into controller request context", async () => {
      const resource = mockResource({
        permissions: {
          list: (() => ({
            effect: "allow",
            policy: { projectId: "proj-123", userId: "user-456" },
          })) as any,
        },
      });
      const tools = resourceToTools(resource);
      const listTool = tools.find((t) => t.name === "list_products")!;

      await listTool.handler(
        { page: 1 },
        { session: { userId: "user-456" }, log: vi.fn().mockResolvedValue(undefined), extra: {} },
      );

      const ctrl = resource.controller as any;
      expect(ctrl.list).toHaveBeenCalled();
      const ctx = ctrl.list.mock.calls[0][0];
      expect(ctx.metadata._policyFilters).toEqual({
        projectId: "proj-123",
        userId: "user-456",
      });
    });

    // Regression pin: AuthorizationDecision.scope must reach the controller as
    // metadata._scope. Before the fix, evaluatePermission() in resourceToTools
    // only extracted `filters` and silently dropped `scope`, breaking custom
    // API-key auth in MCP. Dedicated regression file:
    // tests/integrations/mcp/mcp-permission-scope.test.ts. This inline
    // assertion exists so anyone reading the canonical resourceToTools test
    // file sees the contract pinned beside the existing filter cases.
    it("propagates AuthorizationDecision.scope into controller metadata._scope", async () => {
      const resource = mockResource({
        permissions: {
          list: (() => ({
            effect: "allow",
            scope: {
              kind: "service",
              clientId: "client-acme",
              organizationId: "org-acme",
            },
          })) as any,
        },
      });
      const tools = resourceToTools(resource);
      const listTool = tools.find((t) => t.name === "list_products")!;

      await listTool.handler(
        {},
        { session: null, log: vi.fn().mockResolvedValue(undefined), extra: {} },
      );

      const ctrl = resource.controller as any;
      const ctx = ctrl.list.mock.calls[0][0];
      expect(ctx.metadata._scope).toEqual({
        kind: "service",
        clientId: "client-acme",
        organizationId: "org-acme",
      });
    });

    it("does NOT downgrade an existing session-derived scope (session wins)", async () => {
      const resource = mockResource({
        permissions: {
          list: (() => ({
            effect: "allow",
            scope: {
              kind: "service",
              clientId: "should-not-apply",
              organizationId: "org-narrower",
            },
          })) as any,
        },
      });
      const tools = resourceToTools(resource);
      const listTool = tools.find((t) => t.name === "list_products")!;

      await listTool.handler(
        {},
        {
          session: { userId: "u1", organizationId: "org-session" },
          log: vi.fn().mockResolvedValue(undefined),
          extra: {},
        },
      );

      const ctrl = resource.controller as any;
      const ctx = ctrl.list.mock.calls[0][0];
      // Session scope = member (auth set orgId) → must NOT be overwritten
      expect(ctx.metadata._scope.kind).toBe("member");
      expect(ctx.metadata._scope.organizationId).toBe("org-session");
    });

    it("denies access when permission check returns a deny decision", async () => {
      const resource = mockResource({
        permissions: {
          create: (() => ({
            effect: "deny",
            reason: "Not authorized",
          })) as any,
        },
      });
      const tools = resourceToTools(resource);
      const createTool = tools.find((t) => t.name === "create_product")!;

      const result = await createTool.handler(
        { name: "Widget" },
        { session: { userId: "u1" }, log: vi.fn().mockResolvedValue(undefined), extra: {} },
      );

      expect(result.isError).toBe(true);
      // 2.15.5: canonical ErrorContract JSON shape (arc.forbidden when session present)
      const denied = JSON.parse(result.content[0].text);
      expect(denied).toMatchObject({ code: "arc.forbidden", status: 403 });
      expect(denied.message).toContain("Not authorized");
      expect((resource.controller as any).create).not.toHaveBeenCalled();
    });

    it("denies access when permission check returns false", async () => {
      const resource = mockResource({
        permissions: {
          delete: (() => false) as any,
        },
      });
      const tools = resourceToTools(resource);
      const deleteTool = tools.find((t) => t.name === "delete_product")!;

      const result = await deleteTool.handler(
        { id: "123" },
        { session: null, log: vi.fn().mockResolvedValue(undefined), extra: {} },
      );

      expect(result.isError).toBe(true);
      // No session + denial → arc.unauthorized 401 (mirrors HTTP errorHandler).
      expect(JSON.parse(result.content[0].text)).toMatchObject({
        code: "arc.unauthorized",
        status: 401,
      });
    });

    it("allows access with empty _policyFilters when permission returns true", async () => {
      const resource = mockResource({
        permissions: {
          get: (() => true) as any,
        },
      });
      const tools = resourceToTools(resource);
      const getTool = tools.find((t) => t.name === "get_product")!;

      await getTool.handler(
        { id: "abc" },
        { session: { userId: "u1" }, log: vi.fn().mockResolvedValue(undefined), extra: {} },
      );

      const ctx = (resource.controller as any).get.mock.calls[0][0];
      expect(ctx.metadata._policyFilters).toEqual({});
    });

    it("handles async permission checks", async () => {
      const resource = mockResource({
        permissions: {
          list: (async () => ({
            effect: "allow",
            policy: { ownerId: "async-user" },
          })) as any,
        },
      });
      const tools = resourceToTools(resource);
      const listTool = tools.find((t) => t.name === "list_products")!;

      await listTool.handler(
        {},
        { session: { userId: "async-user" }, log: vi.fn().mockResolvedValue(undefined), extra: {} },
      );

      const ctx = (resource.controller as any).list.mock.calls[0][0];
      expect(ctx.metadata._policyFilters).toEqual({ ownerId: "async-user" });
    });

    it("an ungated slot generates no tool — never an allow-everyone tool", () => {
      const resource = mockResource({ permissions: {} });
      expect(resourceToTools(resource).map((t) => t.name)).toEqual([]);
    });
  });

  describe("tool handlers", () => {
    it("list handler calls controller.list with IRequestContext", async () => {
      const resource = mockResource();
      const tools = resourceToTools(resource);
      const listTool = tools[0];

      const result = await listTool.handler(
        { page: 1, limit: 10 },
        { session: null, log: vi.fn().mockResolvedValue(undefined), extra: {} },
      );

      expect(result.isError).toBeFalsy();
      expect((resource.controller as any).list).toHaveBeenCalled();
    });

    it("create handler passes input as body", async () => {
      const resource = mockResource();
      const tools = resourceToTools(resource);
      const createTool = tools.find((t) => t.name === "create_product")!;

      await createTool.handler(
        { name: "Widget", price: 10 },
        { session: { userId: "u1" }, log: vi.fn().mockResolvedValue(undefined), extra: {} },
      );

      const ctrl = resource.controller as any;
      expect(ctrl.create).toHaveBeenCalled();
      const ctx = ctrl.create.mock.calls[0][0];
      expect(ctx.body).toEqual({ name: "Widget", price: 10 });
    });

    it("returns isError on controller failure", async () => {
      const resource = mockResource();
      // No-envelope contract: controllers THROW on failure (no success: false).
      (resource.controller as any).list.mockRejectedValue(new Error("DB error"));

      const tools = resourceToTools(resource);
      const result = await tools[0].handler(
        {},
        { session: null, log: vi.fn().mockResolvedValue(undefined), extra: {} },
      );

      expect(result.isError).toBe(true);
      // 2.15.5: collapses unknown errors to the canonical arc.internal_error 500
      // shape via toErrorContract so MCP agents see the same JSON HTTP clients do.
      expect(JSON.parse(result.content[0].text)).toMatchObject({
        code: "arc.internal_error",
        status: 500,
        message: "DB error",
      });
    });

    it("catches thrown errors", async () => {
      const resource = mockResource();
      (resource.controller as any).list.mockRejectedValue(new Error("Connection lost"));

      const tools = resourceToTools(resource);
      const result = await tools[0].handler(
        {},
        { session: null, log: vi.fn().mockResolvedValue(undefined), extra: {} },
      );

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("Connection lost");
    });
  });

  describe("input schema — cursor pagination + get projection (2.20)", () => {
    it("list tool advertises `cursor` for keyset pagination (offset still available)", () => {
      const tools = resourceToTools(mockResource());
      const list = tools.find((t) => t.name === "list_products")!;
      expect(toolInputShape(list.inputSchema)).toHaveProperty("cursor");
      expect(toolInputShape(list.inputSchema)).toHaveProperty("page"); // offset path unchanged
      expect(toolInputShape(list.inputSchema)).toHaveProperty("limit");
    });

    it("get tool advertises `select` projection alongside id", () => {
      const tools = resourceToTools(mockResource());
      const get = tools.find((t) => t.name === "get_product")!;
      expect(toolInputShape(get.inputSchema)).toHaveProperty("id");
      expect(toolInputShape(get.inputSchema)).toHaveProperty("select");
    });

    it("delete tool stays id-only — no projection", () => {
      const tools = resourceToTools(mockResource());
      const del = tools.find((t) => t.name === "delete_product")!;
      expect(del.inputSchema).toHaveProperty("id");
      expect(del.inputSchema).not.toHaveProperty("select");
    });

    it("get tool routes `select` through to the controller query (honored by getById)", async () => {
      const resource = mockResource();
      const tools = resourceToTools(resource);
      const get = tools.find((t) => t.name === "get_product")!;

      await get.handler(
        { id: "abc", select: "name,price" },
        // biome-ignore lint/suspicious/noExplicitAny: minimal MCP ctx for test
        { session: { userId: "u1" }, log: vi.fn().mockResolvedValue(undefined), extra: {} } as any,
      );

      const ctx = (resource.controller as any).get.mock.calls[0][0];
      expect(ctx.params.id).toBe("abc");
      // `select` rides in query — QueryResolver forwards it to getById(id, { select }).
      expect(ctx.query.select).toBe("name,price");
    });
  });
});
