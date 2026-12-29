/**
 * `tools/list` shows a caller only the tools it may call: a tool whose gate definitely refuses
 * this caller (the `callable` verdict `arc://schemas` reports) is left out, and a tool whose gate
 * reads request-time state (the record, the body) stays listed.
 */

import { Repository } from "@classytic/mongokit";
import { createMongooseAdapter } from "@classytic/mongokit/adapter";
import Fastify, { type FastifyInstance } from "fastify";
import mongoose from "mongoose";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { defineResource } from "../../../src/core/defineResource.js";
import { mcpPlugin } from "../../../src/integrations/mcp/mcpPlugin.js";
import type { McpAuthResult } from "../../../src/integrations/mcp/types.js";
import {
  allOf,
  anyOf,
  requireOrgMembership,
  requireOrgRole,
  requireRoles,
  requireServiceScope,
} from "../../../src/permissions/index.js";
import type { PermissionCheck } from "../../../src/permissions/types.js";

const ClusterModel =
  mongoose.models.ListCluster ||
  mongoose.model("ListCluster", new mongoose.Schema({ name: String, status: String }));
const DatabaseModel =
  mongoose.models.ListDatabase ||
  mongoose.model("ListDatabase", new mongoose.Schema({ name: String, organizationId: String }));

const platformOnly = () => requireRoles(["platform_admin"]);
/** Reads the record: decided per call, so it can never be ruled out at list time. */
const ownerOfRecord: PermissionCheck = async (ctx) =>
  (ctx.request.body as { owner?: string } | undefined)?.owner === "me";

const cluster = defineResource({
  name: "cluster",
  adapter: createMongooseAdapter({ model: ClusterModel, repository: new Repository(ClusterModel) }),
  tenantField: false,
  crud: { list: true, get: true, update: true },
  permissions: { list: platformOnly(), get: platformOnly(), update: platformOnly() },
  actions: { drain: { permissions: platformOnly(), handler: async (id: string) => ({ id }) } },
});

const database = defineResource({
  name: "database",
  adapter: createMongooseAdapter({
    model: DatabaseModel,
    repository: new Repository(DatabaseModel),
  }),
  tenantField: "organizationId",
  crud: { list: true, get: true },
  permissions: { list: requireOrgMembership(), get: requireOrgMembership() },
  actions: {
    provision: {
      id: false,
      permissions: requireOrgRole(["owner", "admin"]),
      handler: async () => ({}),
    },
    // The gate a storefront puts on its catalogue: staff by role, a program by its key's scope.
    import: {
      id: false,
      permissions: allOf(
        requireOrgMembership(),
        anyOf(requireOrgRole("owner"), requireServiceScope("write:databases")),
      ),
      handler: async () => ({ imported: true }),
    },
    claim: { id: false, permissions: ownerOfRecord, handler: async () => ({ claimed: true }) },
  },
});

const KEYS: Record<string, McpAuthResult> = {
  viewer: { userId: "v1", organizationId: "org-a", roles: [], orgRoles: ["viewer"] },
  owner: { userId: "o1", organizationId: "org-a", roles: [], orgRoles: ["owner"] },
  writeKey: { clientId: "k1", organizationId: "org-a", scopes: ["write:databases"] },
  readKey: { clientId: "k2", organizationId: "org-a", scopes: ["read:databases"] },
  admin: { userId: "p1", roles: ["platform_admin"] },
};

let app: FastifyInstance;
let base: string;

beforeAll(async () => {
  app = Fastify({ logger: false });
  await app.register(mcpPlugin, {
    resources: [cluster, database],
    auth: async (headers: Record<string, string | undefined>) =>
      KEYS[(headers.authorization ?? "").replace("Bearer ", "")] ?? null,
  });
  await app.listen({ port: 0, host: "127.0.0.1" });
  const address = app.server.address();
  base = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
});

afterAll(async () => {
  await app?.close();
});

async function as<T>(
  key: string,
  fn: (client: import("@modelcontextprotocol/client").Client) => Promise<T>,
) {
  const { Client, StreamableHTTPClientTransport } = await import("@modelcontextprotocol/client");
  const client = new Client({ name: `list-${key}`, version: "1.0.0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${key}` } },
    }),
  );
  try {
    return await fn(client);
  } finally {
    await client.close();
  }
}

const names = (key: string) =>
  as(key, async (c) => (await c.listTools()).tools.map((t) => t.name).sort());
const isCluster = (n: string) => n.includes("cluster");

describe("tools/list per caller", () => {
  it("an org viewer sees its org's readable tools and the record-dependent one, no platform tool", async () => {
    const listed = await names("viewer");
    expect(listed.filter(isCluster)).toEqual([]);
    expect(listed.some((n) => n.includes("database") && n.includes("list"))).toBe(true);
    expect(listed.some((n) => n.includes("claim"))).toBe(true);
    expect(listed.some((n) => n.includes("provision"))).toBe(false);
  });

  it("a platform admin sees the platform tools", async () => {
    const listed = await names("admin");
    expect(listed.filter(isCluster).length).toBe(4);
  });

  it("a gate that takes a role or a key lists its tool for the role and the right key only", async () => {
    const offered = async (key: string) => (await names(key)).some((n) => n.includes("import"));
    expect(await offered("owner")).toBe(true);
    expect(await offered("writeKey")).toBe(true);
    expect(await offered("viewer")).toBe(false);
    expect(await offered("readKey")).toBe(false);
  });

  it("an API key sees what its organization's members may read", async () => {
    const listed = await names("readKey");
    expect(listed.some((n) => n.includes("database") && n.includes("list"))).toBe(true);
    expect(listed.some((n) => n.includes("provision"))).toBe(false);
  });

  it("a tool left out of the list is refused if called by name, and never runs", async () => {
    const adminTools = await names("admin");
    const drain = adminTools.find((n) => n.includes("drain"));
    expect(drain).toBeDefined();
    const outcome = await as("viewer", async (c) => {
      try {
        const r = await c.callTool({ name: drain as string, arguments: { id: "c1" } });
        return r.isError === true ? "refused" : "ran";
      } catch {
        return "refused";
      }
    });
    expect(outcome).toBe("refused");
  });
});
