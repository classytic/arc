/**
 * Multi-Tenant & Single-Tenant E2E Tests
 *
 * Tests real data isolation through the full Arc stack:
 *
 * Multi-tenant mode (with multiTenantPreset):
 * - Org-A creates items → organizationId auto-injected
 * - Org-A list → only sees org-A items
 * - Org-B list → only sees org-B items
 * - Org-A get org-B's item by ID → 404 (isolated)
 * - Superadmin list → sees all items (bypass)
 * - No org context → 403
 * - Unauthenticated → 401
 * - Update/delete scoped to org
 *
 * Single-tenant mode (no multiTenantPreset):
 * - All items visible to all authenticated users
 * - No org filtering applied
 *
 * Flexible multi-tenant (allowPublic):
 * - Unauthenticated list → sees all (public, no filtering)
 * - Authenticated list with org → sees only org items
 */

import { createMongooseAdapter } from "@classytic/mongokit/adapter";
import type { FastifyInstance, FastifyRequest } from "fastify";
import mongoose from "mongoose";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BaseController } from "../../src/core/BaseController.js";
import { defineResource } from "../../src/core/defineResource.js";
import { createApp } from "../../src/factory/createApp.js";
import { allowPublic, requireAuth } from "../../src/permissions/index.js";
import { multiTenantPreset } from "../../src/presets/multiTenant.js";
import type { RequestScope } from "../../src/scope/types.js";
import { setupTestDatabase, teardownTestDatabase } from "../setup.js";

const JWT_SECRET = "test-jwt-secret-must-be-at-least-32-chars-long!!";

// Pre-generate valid ObjectIds
const ORG_A = new mongoose.Types.ObjectId().toString();
const ORG_B = new mongoose.Types.ObjectId().toString();
const USER_A1 = new mongoose.Types.ObjectId().toString();
const USER_A2 = new mongoose.Types.ObjectId().toString();
const USER_B1 = new mongoose.Types.ObjectId().toString();
const SUPERADMIN = new mongoose.Types.ObjectId().toString();
const USER_NO_ORG = new mongoose.Types.ObjectId().toString();
/** The create tests' org: their writes never enter another test's counts. */
const ORG_C = new mongoose.Types.ObjectId().toString();
const USER_C1 = new mongoose.Types.ObjectId().toString();

/**
 * Test helper: custom authenticator that also resolves `request.scope`.
 *
 * In production apps, auth adapters (Better Auth, resolveOrgFromHeader) handle
 * scope resolution. For tests using Arc's built-in JWT, we provide a custom
 * `authenticate` function that reads the decoded JWT payload and sets
 * `request.scope` accordingly — including elevated scope for platform admins.
 *
 * This runs inside `authenticate` (a route-level preHandler) so `request.user`
 * is available by the time multiTenant middleware reads `request.scope`.
 *
 * @param superadminRoles Roles that should get 'elevated' scope
 */
function createScopeAwareAuthenticator(superadminRoles: string[] = ["superadmin"]) {
  return async (
    request: FastifyRequest,
    { jwt }: { jwt: { verify: <T>(token: string) => T } | null },
  ): Promise<Record<string, unknown> | null> => {
    if (!jwt) return null;
    const auth = request.headers.authorization;
    if (!auth?.startsWith("Bearer ")) return null;
    const token = auth.slice(7);
    const decoded = jwt.verify<Record<string, unknown>>(token);
    if ((decoded as any).type === "refresh") return null;

    // Set scope BEFORE returning user — authPlugin will skip scope resolution
    // if scope is already set (not 'public')
    const userRoles = (Array.isArray(decoded.role) ? decoded.role : []) as string[];
    const orgId = decoded.organizationId as string | undefined;

    if (superadminRoles.some((r) => userRoles.includes(r))) {
      // Elevated scope: don't carry organizationId from JWT — platform admins
      // are "above" orgs. Org scoping for elevated users comes from explicit
      // headers (e.g. x-organization-id), not from the JWT payload.
      (request as any).scope = {
        kind: "elevated",
        elevatedBy: String(decoded.id ?? decoded._id ?? "admin"),
      } satisfies RequestScope;
    } else if (orgId) {
      (request as any).scope = {
        kind: "member",
        organizationId: orgId,
        orgRoles: userRoles,
      } satisfies RequestScope;
    }
    // else: stays 'public', authPlugin will promote to 'authenticated'

    return decoded;
  };
}

/** A seed write that must land: a failed seed fails its hook instead of shifting a later count. */
async function seed(
  app: FastifyInstance,
  url: string,
  token: string,
  payload: Record<string, unknown>,
): Promise<{ _id: string }> {
  const res = await app.inject({
    method: "POST",
    url,
    headers: { authorization: `Bearer ${token}` },
    payload,
  });
  if (res.statusCode !== 201) throw new Error(`seed POST ${url} -> ${res.statusCode}: ${res.body}`);
  return JSON.parse(res.body);
}

// ============================================================================
// Multi-Tenant E2E
// ============================================================================

describe("Multi-Tenant E2E (data isolation)", () => {
  let app: FastifyInstance;

  const InvoiceSchema = new mongoose.Schema(
    {
      title: { type: String, required: true },
      amount: { type: Number, required: true },
      organizationId: { type: mongoose.Schema.Types.ObjectId, index: true },
      createdBy: { type: mongoose.Schema.Types.ObjectId },
    },
    { timestamps: true },
  );

  beforeAll(async () => {
    await setupTestDatabase();

    const InvoiceModel = mongoose.models.MTInvoice || mongoose.model("MTInvoice", InvoiceSchema);
    // The fixture is finished before any test: collection and indexes built, not racing the first request.
    await InvoiceModel.init();
    const { Repository } = require("@classytic/mongokit");
    const repo = new Repository(InvoiceModel);
    const ctrl = new BaseController(repo);

    // Apply multiTenant preset
    const resourceConfig = {
      name: "invoice",
      adapter: createMongooseAdapter({ model: InvoiceModel, repository: repo }),
      controller: ctrl,
      prefix: "/invoices",
      tag: "Invoices",
      permissions: {
        list: requireAuth(),
        get: requireAuth(),
        create: requireAuth(),
        update: requireAuth(),
        delete: requireAuth(),
      },
    };

    // Apply the preset to get middlewares (no bypassRoles — elevated scope handles bypass)
    const preset = multiTenantPreset();
    const withPreset = {
      ...resourceConfig,
      middlewares: preset.middlewares,
    };

    const resource = defineResource(withPreset);

    app = await createApp({
      preset: "development",
      auth: {
        type: "jwt",
        jwt: { secret: JWT_SECRET },
        authenticate: createScopeAwareAuthenticator(["superadmin"]),
      },
      logger: false,
      helmet: false,
      rateLimit: false,
      plugins: async (fastify) => {
        await fastify.register(resource.toPlugin());
      },
    });

    await app.ready();
  });

  afterAll(async () => {
    await app?.close();
    await teardownTestDatabase();
  });

  function issueToken(payload: Record<string, unknown>) {
    return app.auth.issueTokens(payload).accessToken;
  }

  function authHeader(token: string) {
    return { authorization: `Bearer ${token}` };
  }

  // --------------------------------------------------------------------------
  // Create with org injection
  // --------------------------------------------------------------------------

  describe("Create — organizationId auto-injection", () => {
    it("should inject organizationId from user context on create", async () => {
      const token = issueToken({ id: USER_C1, role: ["user"], organizationId: ORG_C });

      const res = await app.inject({
        method: "POST",
        url: "/invoices",
        headers: authHeader(token),
        payload: { title: "Invoice C-1", amount: 100 },
      });

      expect(res.statusCode).toBe(201);
      const body = JSON.parse(res.body);
      expect(body.title).toBe("Invoice C-1");
      expect(body.organizationId).toBe(ORG_C);
    });

    it("should reject create without org context", async () => {
      const token = issueToken({ id: USER_NO_ORG, role: ["user"] }); // No organizationId

      const res = await app.inject({
        method: "POST",
        url: "/invoices",
        headers: authHeader(token),
        payload: { title: "Orphan Invoice", amount: 50 },
      });

      // multiTenant injection middleware → 403 (tenant context required).
      // 2.7.1+: the multiTenant preset reports the specific missing tenant
      // field name(s) so multi-field configs can pinpoint which dimension
      // failed. For the default single-field case the field is `organizationId`.
      expect(res.statusCode).toBe(403);
      const body = JSON.parse(res.body);
      expect(body.message).toContain("Tenant context incomplete");
      expect(body.message).toContain("organizationId");
    });
  });

  // --------------------------------------------------------------------------
  // Seed data for isolation tests
  // --------------------------------------------------------------------------

  describe("Data isolation", () => {
    beforeAll(async () => {
      // Create 3 invoices for Org-A
      const tokenA = issueToken({ id: USER_A1, role: ["user"], organizationId: ORG_A });
      for (const inv of [
        { title: "Org-A Invoice 1", amount: 100 },
        { title: "Org-A Invoice 2", amount: 200 },
        { title: "Org-A Invoice 3", amount: 300 },
      ]) {
        await seed(app, "/invoices", tokenA, inv);
      }

      // Create 2 invoices for Org-B
      const tokenB = issueToken({ id: USER_B1, role: ["user"], organizationId: ORG_B });
      for (const inv of [
        { title: "Org-B Invoice 1", amount: 500 },
        { title: "Org-B Invoice 2", amount: 600 },
      ]) {
        await seed(app, "/invoices", tokenB, inv);
      }
    });

    it("Org-A user should only see Org-A invoices", async () => {
      const token = issueToken({ id: USER_A1, role: ["user"], organizationId: ORG_A });

      const res = await app.inject({
        method: "GET",
        url: "/invoices",
        headers: authHeader(token),
      });

      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.data.length).toBe(3);
      body.data.forEach((d: any) => {
        expect(d.organizationId).toBe(ORG_A);
      });
    });

    it("Org-B user should only see Org-B invoices", async () => {
      const token = issueToken({ id: USER_B1, role: ["user"], organizationId: ORG_B });

      const res = await app.inject({
        method: "GET",
        url: "/invoices",
        headers: authHeader(token),
      });

      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.data.length).toBe(2);
      body.data.forEach((d: any) => {
        expect(d.organizationId).toBe(ORG_B);
      });
    });

    it("different user in same org should see same org data", async () => {
      const token = issueToken({ id: USER_A2, role: ["user"], organizationId: ORG_A });

      const res = await app.inject({
        method: "GET",
        url: "/invoices",
        headers: authHeader(token),
      });

      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.data.length).toBe(3);
    });

    it("Org-A user cannot get Org-B invoice by ID (cross-tenant)", async () => {
      // First get an Org-B invoice ID
      const tokenB = issueToken({ id: USER_B1, role: ["user"], organizationId: ORG_B });
      const listRes = await app.inject({
        method: "GET",
        url: "/invoices",
        headers: authHeader(tokenB),
      });
      const orgBInvoiceId = JSON.parse(listRes.body).data[0]._id;

      // Try to access it as Org-A user
      const tokenA = issueToken({ id: USER_A1, role: ["user"], organizationId: ORG_A });
      const getRes = await app.inject({
        method: "GET",
        url: `/invoices/${orgBInvoiceId}`,
        headers: authHeader(tokenA),
      });

      // Should be 404 — policy filter scopes query to ORG_A, so ORG_B's item not found
      expect(getRes.statusCode).toBe(404);
    });

    it("Org-A user cannot update Org-B invoice (cross-tenant)", async () => {
      // Get Org-B invoice ID
      const tokenB = issueToken({ id: USER_B1, role: ["user"], organizationId: ORG_B });
      const listRes = await app.inject({
        method: "GET",
        url: "/invoices",
        headers: authHeader(tokenB),
      });
      const orgBInvoiceId = JSON.parse(listRes.body).data[0]._id;

      // Try to update as Org-A
      const tokenA = issueToken({ id: USER_A1, role: ["user"], organizationId: ORG_A });
      const updateRes = await app.inject({
        method: "PATCH",
        url: `/invoices/${orgBInvoiceId}`,
        headers: authHeader(tokenA),
        payload: { title: "Hacked by Org-A" },
      });

      expect(updateRes.statusCode).toBe(404);
    });

    it("Org-A user cannot delete Org-B invoice (cross-tenant)", async () => {
      const tokenB = issueToken({ id: USER_B1, role: ["user"], organizationId: ORG_B });
      const listRes = await app.inject({
        method: "GET",
        url: "/invoices",
        headers: authHeader(tokenB),
      });
      const orgBInvoiceId = JSON.parse(listRes.body).data[0]._id;

      const tokenA = issueToken({ id: USER_A1, role: ["user"], organizationId: ORG_A });
      const deleteRes = await app.inject({
        method: "DELETE",
        url: `/invoices/${orgBInvoiceId}`,
        headers: authHeader(tokenA),
      });

      expect(deleteRes.statusCode).toBe(404);
    });
  });

  // --------------------------------------------------------------------------
  // Superadmin bypass
  // --------------------------------------------------------------------------

  describe("Superadmin bypass", () => {
    it("superadmin should see ALL invoices across orgs", async () => {
      const token = issueToken({ id: SUPERADMIN, role: ["superadmin"], organizationId: ORG_A });

      const res = await app.inject({
        method: "GET",
        url: "/invoices",
        headers: authHeader(token),
      });

      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      // every seeded invoice of both orgs (the create tests' org may add more)
      const titles = body.data.map((d: { title: string }) => d.title);
      expect(titles).toEqual(
        expect.arrayContaining([
          "Org-A Invoice 1",
          "Org-A Invoice 2",
          "Org-A Invoice 3",
          "Org-B Invoice 1",
          "Org-B Invoice 2",
        ]),
      );
    });

    it("superadmin should get any invoice regardless of org", async () => {
      // Get Org-B invoice
      const tokenB = issueToken({ id: USER_B1, role: ["user"], organizationId: ORG_B });
      const listRes = await app.inject({
        method: "GET",
        url: "/invoices",
        headers: authHeader(tokenB),
      });
      const orgBInvoiceId = JSON.parse(listRes.body).data[0]._id;

      // Superadmin can access it
      const adminToken = issueToken({ id: SUPERADMIN, role: ["superadmin"] });
      const getRes = await app.inject({
        method: "GET",
        url: `/invoices/${orgBInvoiceId}`,
        headers: authHeader(adminToken),
      });

      expect(getRes.statusCode).toBe(200);
    });
  });

  // --------------------------------------------------------------------------
  // Auth enforcement
  // --------------------------------------------------------------------------

  describe("Auth enforcement", () => {
    it("unauthenticated request should get 401", async () => {
      const res = await app.inject({
        method: "GET",
        url: "/invoices",
      });
      expect(res.statusCode).toBe(401);
    });

    it("user without org context should get 403 on list", async () => {
      const token = issueToken({ id: USER_NO_ORG, role: ["user"] });

      const res = await app.inject({
        method: "GET",
        url: "/invoices",
        headers: authHeader(token),
      });

      expect(res.statusCode).toBe(403);
    });
  });
});

// ============================================================================
// Single-Tenant E2E (no multiTenant preset)
// ============================================================================

describe("Single-Tenant E2E (no org filtering)", () => {
  let app: FastifyInstance;

  const NoteSchema = new mongoose.Schema(
    {
      title: { type: String, required: true },
      content: String,
      createdBy: { type: mongoose.Schema.Types.ObjectId },
    },
    { timestamps: true },
  );

  beforeAll(async () => {
    await setupTestDatabase();

    const NoteModel = mongoose.models.STNote || mongoose.model("STNote", NoteSchema);
    // The fixture is finished before any test: collection and indexes built, not racing the first request.
    await NoteModel.init();
    const { Repository } = require("@classytic/mongokit");
    const repo = new Repository(NoteModel);
    const ctrl = new BaseController(repo);

    // NO multiTenant preset — single-tenant mode
    const resource = defineResource({
      name: "note",
      adapter: createMongooseAdapter({ model: NoteModel, repository: repo }),
      controller: ctrl,
      prefix: "/notes",
      tag: "Notes",
      permissions: {
        list: requireAuth(),
        get: requireAuth(),
        create: requireAuth(),
        update: requireAuth(),
        delete: requireAuth(),
      },
    });

    app = await createApp({
      preset: "development",
      auth: { type: "jwt", jwt: { secret: JWT_SECRET } },
      logger: false,
      helmet: false,
      rateLimit: false,
      plugins: async (fastify) => {
        await fastify.register(resource.toPlugin());
      },
    });

    await app.ready();

    // Seed data from different "users" (single-tenant = no org filtering)
    const token1 = app.auth.issueTokens({ id: USER_A1, role: ["user"] }).accessToken;
    const token2 = app.auth.issueTokens({ id: USER_B1, role: ["user"] }).accessToken;

    for (const title of ["Note by User-A1 #1", "Note by User-A1 #2"]) {
      await seed(app, "/notes", token1, { title, content: "Some content" });
    }

    for (const title of ["Note by User-B1 #1", "Note by User-B1 #2", "Note by User-B1 #3"]) {
      await seed(app, "/notes", token2, { title, content: "Some content" });
    }
  });

  afterAll(async () => {
    await app?.close();
    await teardownTestDatabase();
  });

  it("all users should see ALL notes (no org filtering)", async () => {
    const token = app.auth.issueTokens({ id: USER_A1, role: ["user"] }).accessToken;

    const res = await app.inject({
      method: "GET",
      url: "/notes",
      headers: { authorization: `Bearer ${token}` },
    });

    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.data.length).toBe(5); // All 5 notes visible
  });

  it("any user can get any note by ID", async () => {
    // User A creates, User B reads
    const tokenA = app.auth.issueTokens({ id: USER_A1, role: ["user"] }).accessToken;
    const listRes = await app.inject({
      method: "GET",
      url: "/notes",
      headers: { authorization: `Bearer ${tokenA}` },
    });
    const noteId = JSON.parse(listRes.body).data[0]._id;

    const tokenB = app.auth.issueTokens({ id: USER_B1, role: ["user"] }).accessToken;
    const getRes = await app.inject({
      method: "GET",
      url: `/notes/${noteId}`,
      headers: { authorization: `Bearer ${tokenB}` },
    });

    expect(getRes.statusCode).toBe(200);
  });

  it("any user can update any note", async () => {
    const token = app.auth.issueTokens({ id: USER_A1, role: ["user"] }).accessToken;
    const listRes = await app.inject({
      method: "GET",
      url: "/notes",
      headers: { authorization: `Bearer ${token}` },
    });
    const noteId = JSON.parse(listRes.body).data[0]._id;

    const tokenB = app.auth.issueTokens({ id: USER_B1, role: ["user"] }).accessToken;
    const updateRes = await app.inject({
      method: "PATCH",
      url: `/notes/${noteId}`,
      headers: { authorization: `Bearer ${tokenB}` },
      payload: { title: "Updated by User-B1" },
    });

    expect(updateRes.statusCode).toBe(200);
    expect(JSON.parse(updateRes.body).title).toBe("Updated by User-B1");
  });

  it("unauthenticated users still get 401", async () => {
    const res = await app.inject({ method: "GET", url: "/notes" });
    expect(res.statusCode).toBe(401);
  });
});

// ============================================================================
// Flexible Multi-Tenant (allowPublic routes)
// ============================================================================

describe("Flexible Multi-Tenant (allowPublic list/get)", () => {
  let app: FastifyInstance;

  const CatalogSchema = new mongoose.Schema(
    {
      name: { type: String, required: true },
      price: Number,
      organizationId: { type: mongoose.Schema.Types.ObjectId, index: true },
      createdBy: { type: mongoose.Schema.Types.ObjectId },
    },
    { timestamps: true },
  );

  beforeAll(async () => {
    await setupTestDatabase();

    const CatalogModel =
      mongoose.models.FlexCatalog || mongoose.model("FlexCatalog", CatalogSchema);
    // The fixture is finished before any test: collection and indexes built, not racing the first request.
    await CatalogModel.init();
    const { Repository } = require("@classytic/mongokit");
    const repo = new Repository(CatalogModel);
    const ctrl = new BaseController(repo);

    // Apply multiTenant with allowPublic for list and get (no bypassRoles — elevated scope handles bypass)
    const preset = multiTenantPreset({
      allowPublic: ["list", "get"],
    });

    const resource = defineResource({
      name: "catalog",
      adapter: createMongooseAdapter({ model: CatalogModel, repository: repo }),
      controller: ctrl,
      prefix: "/catalog",
      tag: "Catalog",
      permissions: {
        list: allowPublic(),
        get: allowPublic(),
        create: requireAuth(),
        update: requireAuth(),
        delete: requireAuth(),
      },
      middlewares: preset.middlewares,
    });

    app = await createApp({
      preset: "development",
      auth: {
        type: "jwt",
        jwt: { secret: JWT_SECRET },
        authenticate: createScopeAwareAuthenticator(["superadmin"]),
      },
      logger: false,
      helmet: false,
      rateLimit: false,
      plugins: async (fastify) => {
        await fastify.register(resource.toPlugin());
      },
    });

    await app.ready();

    // Seed: 2 items for Org-A, 1 item for Org-B
    const tokenA = app.auth.issueTokens({
      id: USER_A1,
      role: ["user"],
      organizationId: ORG_A,
    }).accessToken;
    const tokenB = app.auth.issueTokens({
      id: USER_B1,
      role: ["user"],
      organizationId: ORG_B,
    }).accessToken;

    await seed(app, "/catalog", tokenA, { name: "Org-A Product 1", price: 10 });
    await seed(app, "/catalog", tokenA, { name: "Org-A Product 2", price: 20 });
    await seed(app, "/catalog", tokenB, { name: "Org-B Product 1", price: 30 });
  });

  afterAll(async () => {
    await app?.close();
    await teardownTestDatabase();
  });

  it("unauthenticated list should see ALL items (public, no org filter)", async () => {
    const res = await app.inject({ method: "GET", url: "/catalog" });

    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.data.length).toBe(3); // All items visible
  });

  it("authenticated user WITH org context should see only their org items", async () => {
    // optionalAuthenticate parses the JWT on allowPublic() routes without requiring it.
    // This populates request.user → flexible filter extracts org → applies filter.
    const token = app.auth.issueTokens({
      id: USER_A1,
      role: ["user"],
      organizationId: ORG_A,
    }).accessToken;

    const res = await app.inject({
      method: "GET",
      url: "/catalog",
      headers: { authorization: `Bearer ${token}` },
    });

    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    // Only 2 Org-A items — optionalAuthenticate populated user, flexible filter applied
    expect(body.data.length).toBe(2);
    body.data.forEach((d: any) => {
      expect(d.organizationId).toBe(ORG_A);
    });
  });

  it("authenticated user WITHOUT org context on allowPublic route sees ALL items", async () => {
    // User has valid JWT but no organizationId — flexible filter passes through (public data)
    const token = app.auth.issueTokens({ id: USER_NO_ORG, role: ["user"] }).accessToken;

    const res = await app.inject({
      method: "GET",
      url: "/catalog",
      headers: { authorization: `Bearer ${token}` },
    });

    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    // All 3 items visible — user is authenticated but has no org, so no filtering
    expect(body.data.length).toBe(3);
  });

  it("unauthenticated get by ID should work (public)", async () => {
    // Get an ID first
    const listRes = await app.inject({ method: "GET", url: "/catalog" });
    const itemId = JSON.parse(listRes.body).data[0]._id;

    const getRes = await app.inject({ method: "GET", url: `/catalog/${itemId}` });
    expect(getRes.statusCode).toBe(200);
  });

  it("create still requires auth + org context", async () => {
    // No auth → 401
    const noAuthRes = await app.inject({
      method: "POST",
      url: "/catalog",
      payload: { name: "Sneaky", price: 999 },
    });
    expect(noAuthRes.statusCode).toBe(401);

    // Auth but no org → 403 (tenant injection requires org)
    const noOrgToken = app.auth.issueTokens({ id: USER_NO_ORG, role: ["user"] }).accessToken;
    const noOrgRes = await app.inject({
      method: "POST",
      url: "/catalog",
      headers: { authorization: `Bearer ${noOrgToken}` },
      payload: { name: "Orphan", price: 1 },
    });
    expect(noOrgRes.statusCode).toBe(403);
  });
});

// ============================================================================
// Platform-Universal E2E (tenantField: false — no org filtering)
// ============================================================================

describe("Platform-Universal E2E (tenantField: false)", () => {
  let app: FastifyInstance;

  const CustomerSchema = new mongoose.Schema(
    {
      name: { type: String, required: true },
      phone: { type: String, required: true },
      email: String,
      createdBy: { type: mongoose.Schema.Types.ObjectId },
    },
    { timestamps: true },
  );

  beforeAll(async () => {
    await setupTestDatabase();

    const CustomerModel =
      mongoose.models.PlatformCustomer || mongoose.model("PlatformCustomer", CustomerSchema);
    // The fixture is finished before any test: collection and indexes built, not racing the first request.
    await CustomerModel.init();
    const { Repository } = require("@classytic/mongokit");
    const repo = new Repository(CustomerModel);

    // Platform-universal resource: tenantField: false disables org filtering
    const resource = defineResource({
      name: "customer",
      adapter: createMongooseAdapter({ model: CustomerModel, repository: repo }),
      prefix: "/customers",
      tag: "Customers",
      tenantField: false,
      permissions: {
        list: requireAuth(),
        get: requireAuth(),
        create: requireAuth(),
        update: requireAuth(),
        delete: requireAuth(),
      },
    });

    app = await createApp({
      preset: "development",
      auth: {
        type: "jwt",
        jwt: { secret: JWT_SECRET },
        authenticate: createScopeAwareAuthenticator(["superadmin"]),
      },
      logger: false,
      helmet: false,
      rateLimit: false,
      plugins: async (fastify) => {
        await fastify.register(resource.toPlugin());
      },
    });

    await app.ready();
  });

  afterAll(async () => {
    await app?.close();
    await teardownTestDatabase();
  });

  function issueToken(payload: Record<string, unknown>) {
    return app.auth.issueTokens(payload).accessToken;
  }

  function authHeader(token: string) {
    return { authorization: `Bearer ${token}` };
  }

  // --------------------------------------------------------------------------
  // Create — no organizationId injection
  // --------------------------------------------------------------------------

  describe("Create — no org injection", () => {
    it("should create item WITHOUT organizationId even when user has org context", async () => {
      const token = issueToken({ id: USER_A1, role: ["user"], organizationId: ORG_A });

      const res = await app.inject({
        method: "POST",
        url: "/customers",
        headers: authHeader(token),
        payload: { name: "John Doe", phone: "+1234567890" },
      });

      expect(res.statusCode).toBe(201);
      const body = JSON.parse(res.body);
      expect(body.name).toBe("John Doe");
      // organizationId should NOT be injected — platform-universal
      expect(body.organizationId).toBeUndefined();
    });

    it("should create item when user has no org context", async () => {
      const token = issueToken({ id: USER_NO_ORG, role: ["user"] });

      const res = await app.inject({
        method: "POST",
        url: "/customers",
        headers: authHeader(token),
        payload: { name: "Jane Doe", phone: "+0987654321" },
      });

      // Should succeed — platform-universal resources don't require org context
      expect(res.statusCode).toBe(201);
      const body = JSON.parse(res.body);
      expect(body.name).toBe("Jane Doe");
    });
  });

  // --------------------------------------------------------------------------
  // Cross-org visibility — all users see ALL items
  // --------------------------------------------------------------------------

  describe("Cross-org visibility", () => {
    /** Both orgs' seeds, whoever asks: the create tests above may add more rows. */
    const SEEDED_CUSTOMERS = expect.arrayContaining(["Customer from Org-A", "Customer from Org-B"]);
    const customerNames = (body: { data: Array<{ name: string }> }) => body.data.map((d) => d.name);

    beforeAll(async () => {
      // Seed additional data from different orgs
      const tokenA = issueToken({ id: USER_A1, role: ["user"], organizationId: ORG_A });
      const tokenB = issueToken({ id: USER_B1, role: ["user"], organizationId: ORG_B });

      await seed(app, "/customers", tokenA, { name: "Customer from Org-A", phone: "+111" });
      await seed(app, "/customers", tokenB, { name: "Customer from Org-B", phone: "+222" });
    });

    it("Org-A user should see ALL customers (no org filtering)", async () => {
      const token = issueToken({ id: USER_A1, role: ["user"], organizationId: ORG_A });

      const res = await app.inject({
        method: "GET",
        url: "/customers",
        headers: authHeader(token),
      });

      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(customerNames(body)).toEqual(SEEDED_CUSTOMERS);
    });

    it("Org-B user should see ALL customers (no org filtering)", async () => {
      const token = issueToken({ id: USER_B1, role: ["user"], organizationId: ORG_B });

      const res = await app.inject({
        method: "GET",
        url: "/customers",
        headers: authHeader(token),
      });

      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(customerNames(body)).toEqual(SEEDED_CUSTOMERS);
    });

    it("user without org context should see ALL customers", async () => {
      const token = issueToken({ id: USER_NO_ORG, role: ["user"] });

      const res = await app.inject({
        method: "GET",
        url: "/customers",
        headers: authHeader(token),
      });

      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(customerNames(body)).toEqual(SEEDED_CUSTOMERS);
    });
  });

  // --------------------------------------------------------------------------
  // Get/Update/Delete — no cross-org restriction
  // --------------------------------------------------------------------------

  describe("Get/Update/Delete — no cross-org restriction", () => {
    let customerId: string;

    beforeAll(async () => {
      // Create a customer as Org-A user
      const token = issueToken({ id: USER_A1, role: ["user"], organizationId: ORG_A });
      customerId = (
        await seed(app, "/customers", token, { name: "Shared Customer", phone: "+333" })
      )._id;
    });

    it("Org-B user can get customer created by Org-A user", async () => {
      const token = issueToken({ id: USER_B1, role: ["user"], organizationId: ORG_B });

      const res = await app.inject({
        method: "GET",
        url: `/customers/${customerId}`,
        headers: authHeader(token),
      });

      expect(res.statusCode).toBe(200);
      expect(JSON.parse(res.body).name).toBe("Shared Customer");
    });

    it("Org-B user can update customer created by Org-A user", async () => {
      const token = issueToken({ id: USER_B1, role: ["user"], organizationId: ORG_B });

      const res = await app.inject({
        method: "PATCH",
        url: `/customers/${customerId}`,
        headers: authHeader(token),
        payload: { name: "Updated by Org-B" },
      });

      expect(res.statusCode).toBe(200);
      expect(JSON.parse(res.body).name).toBe("Updated by Org-B");
    });

    it("Org-B user can delete customer created by Org-A user", async () => {
      const token = issueToken({ id: USER_B1, role: ["user"], organizationId: ORG_B });

      const res = await app.inject({
        method: "DELETE",
        url: `/customers/${customerId}`,
        headers: authHeader(token),
      });

      expect(res.statusCode).toBe(200);
    });
  });

  // --------------------------------------------------------------------------
  // Auth enforcement — still requires authentication
  // --------------------------------------------------------------------------

  describe("Auth enforcement", () => {
    it("unauthenticated request should get 401", async () => {
      const res = await app.inject({
        method: "GET",
        url: "/customers",
      });
      expect(res.statusCode).toBe(401);
    });

    it("unauthenticated create should get 401", async () => {
      const res = await app.inject({
        method: "POST",
        url: "/customers",
        payload: { name: "Sneaky", phone: "+999" },
      });
      expect(res.statusCode).toBe(401);
    });
  });
});
