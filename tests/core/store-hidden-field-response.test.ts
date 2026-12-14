/**
 * A path the store omits from a default read (mongoose `select: false`, reported by the adapter's
 * `hiddenFieldPaths()`) never reaches a response, and neither does a `fieldRules` hidden field:
 * create, update, action and MCP responses, for every caller including an elevated one.
 *
 * A write returns the document it wrote (`save()` keeps every path), so a read's projection never
 * applied to it: `POST` answered with the `select: false` paths a `GET` omits.
 */
import { Repository } from "@classytic/mongokit";
import { createMongooseAdapter } from "@classytic/mongokit/adapter";
import Fastify, { type FastifyInstance } from "fastify";
import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose, { type Model, Schema } from "mongoose";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { defineResource } from "../../src/core/defineResource.js";
import { resourceToTools } from "../../src/integrations/mcp/resourceToTools.js";
import type {
  CallToolResult,
  McpAuthResult,
  ToolContext,
} from "../../src/integrations/mcp/types.js";
import { allowPublic } from "../../src/permissions/index.js";

interface IVault {
  name: string;
  secret?: string;
  trail?: Array<{ event: string }>;
  lines?: Array<{ sku: string; cost?: number }>;
  internal?: string;
}

const lineSchema = new Schema(
  { sku: String, cost: { type: Number, select: false } },
  { _id: false },
);
const vaultSchema = new Schema<IVault>({
  name: { type: String, required: true },
  secret: { type: String, select: false, default: "s0" },
  trail: { type: [new Schema({ event: String }, { _id: false })], select: false, default: [] },
  lines: { type: [lineSchema], default: [] },
  internal: { type: String, default: "i0" },
});

/** Every path a response must not carry. */
const STORE_HIDDEN = ["secret", "trail", "lines.cost"];

let mongoServer: MongoMemoryServer;
let Vault: Model<IVault>;
let app: FastifyInstance;
let resource: ReturnType<typeof buildResource>;

function buildResource() {
  const repo = new Repository<IVault>(Vault);
  // What mongokit >=3.51 `MongooseAdapter.hiddenFieldPaths()` reports for this schema.
  const adapter = Object.assign(createMongooseAdapter(Vault, repo), {
    hiddenFieldPaths: () => [...STORE_HIDDEN],
  });
  return defineResource({
    name: "vault",
    prefix: "/vaults",
    adapter,
    tenantField: false,
    schemaOptions: { fieldRules: { internal: { hidden: true } } },
    permissions: {
      list: allowPublic(),
      get: allowPublic(),
      create: allowPublic(),
      update: allowPublic(),
      delete: allowPublic(),
    },
    actions: {
      rotate: {
        permissions: allowPublic(),
        // A hydrated document whose hidden paths were just written: the shape every action
        // that saves and returns its document has.
        handler: async (id: string) => {
          const doc = await Vault.findById(id).select("+secret +trail");
          if (!doc) throw new Error("not found");
          doc.secret = "rotated";
          doc.trail?.push({ event: "rotated" });
          doc.internal = "i1";
          await doc.save();
          return doc;
        },
      },
    },
  });
}

/** The fields no response may carry; `lines[].cost` checked per element. */
function expectNoHidden(body: Record<string, unknown>): void {
  expect(body).not.toHaveProperty("secret");
  expect(body).not.toHaveProperty("trail");
  expect(body).not.toHaveProperty("internal");
  for (const line of (body.lines ?? []) as Record<string, unknown>[]) {
    expect(line).toHaveProperty("sku");
    expect(line).not.toHaveProperty("cost");
  }
}

const ELEVATED = { kind: "elevated", userId: "admin", elevatedBy: "admin" };

beforeAll(async () => {
  mongoServer = await MongoMemoryServer.create();
  await mongoose.connect(mongoServer.getUri());
  Vault =
    mongoose.models.StoreHiddenVault ?? mongoose.model<IVault>("StoreHiddenVault", vaultSchema);
  resource = buildResource();
  app = Fastify({ logger: false });
  // `x-elevated: 1` answers as a platform admin; elevation skips role rules, never hidden ones.
  app.addHook("onRequest", async (req) => {
    if (req.headers["x-elevated"] === "1") {
      (req as { scope?: unknown }).scope = ELEVATED;
      (req as { user?: unknown }).user = { id: "admin", role: ["superadmin"] };
    }
  });
  await app.register(resource.toPlugin());
  await app.ready();
}, 60_000);

afterAll(async () => {
  await app?.close();
  await mongoose.disconnect();
  await mongoServer?.stop();
});

async function create(headers: Record<string, string> = {}) {
  const res = await app.inject({
    method: "POST",
    url: "/vaults",
    headers,
    payload: { name: "v", lines: [{ sku: "a" }, { sku: "b" }] },
  });
  expect(res.statusCode).toBe(201);
  return res.json() as Record<string, unknown>;
}

describe.each([
  ["a public caller", {}],
  ["an elevated caller", { "x-elevated": "1" }],
])("store-hidden and fieldRules-hidden paths never reach %s", (_label, headers) => {
  it("create", async () => {
    const body = await create(headers);
    expect(body.name).toBe("v");
    expectNoHidden(body);
    // The write did store them: the response omits, the store keeps.
    const stored = await Vault.findById(body._id).select("+secret +trail").lean();
    expect(stored?.secret).toBe("s0");
    expect(stored?.trail).toEqual([]);
  });

  it("update", async () => {
    const { _id } = await create(headers);
    const res = await app.inject({
      method: "PATCH",
      url: `/vaults/${String(_id)}`,
      headers,
      payload: { name: "renamed" },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as Record<string, unknown>;
    expect(body.name).toBe("renamed");
    expectNoHidden(body);
  });

  it("action", async () => {
    const { _id } = await create(headers);
    const res = await app.inject({
      method: "POST",
      url: `/vaults/${String(_id)}/action`,
      headers,
      payload: { action: "rotate" },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as Record<string, unknown>;
    expect(body.name).toBe("v");
    expectNoHidden(body);
  });

  it("get and list", async () => {
    const { _id } = await create(headers);
    const one = await app.inject({ method: "GET", url: `/vaults/${String(_id)}`, headers });
    expectNoHidden(one.json() as Record<string, unknown>);
    const list = await app.inject({ method: "GET", url: "/vaults", headers });
    for (const row of (list.json() as { data: Record<string, unknown>[] }).data)
      expectNoHidden(row);
  });
});

describe("MCP tools", () => {
  async function call(tool: string, input: Record<string, unknown>, session: McpAuthResult) {
    const found = resourceToTools(resource).find((t) => t.name === tool);
    if (!found) throw new Error(`tool ${tool} not generated`);
    const ctx: ToolContext = { session, log: async () => {}, extra: {} };
    const result = (await found.handler(input, ctx)) as CallToolResult;
    expect(result.isError).not.toBe(true);
    const out = JSON.parse((result.content[0] as { text: string }).text) as Record<string, unknown>;
    // A response with `meta` (create's message) is `{ data, ...meta }`.
    return (out.data ?? out) as Record<string, unknown>;
  }

  it("create and update tool results omit every hidden path", async () => {
    const session = { userId: "u1", roles: [] } as McpAuthResult;
    const created = await call("vault_create", { name: "m", lines: [{ sku: "x" }] }, session);
    expect(created.name).toBe("m");
    expectNoHidden(created);
    const updated = await call("vault_update", { id: String(created._id), name: "m2" }, session);
    expect(updated.name).toBe("m2");
    expectNoHidden(updated);
  });
});

describe("introspection", () => {
  it("`fields` stays the declared map; `responseFields` carries the derived hidden paths", () => {
    expect(resource.fields).toBeUndefined();
    expect(Object.keys(resource.responseFields ?? {}).sort()).toEqual(
      [...STORE_HIDDEN, "internal"].sort(),
    );
  });
});

describe("a dotted hidden path", () => {
  it("is removed at its depth, through arrays, without touching the source object", async () => {
    const { applyFieldReadPermissions } = await import("../../src/permissions/fields.js");
    const source = {
      name: "n",
      lines: [
        { sku: "a", cost: 1 },
        { sku: "b", cost: 2 },
      ],
      meta: { token: "t", note: "k" },
    };
    const out = applyFieldReadPermissions(
      source,
      { "lines.cost": { _type: "hidden" }, "meta.token": { _type: "hidden" } },
      [],
    );
    expect(out).toEqual({ name: "n", lines: [{ sku: "a" }, { sku: "b" }], meta: { note: "k" } });
    // A cached or shared document must come out intact.
    expect(source.lines[0]).toEqual({ sku: "a", cost: 1 });
    expect(source.meta.token).toBe("t");
  });
});

describe("MCP tool input schemas never offer a store-hidden path", () => {
  const keysOf = (tool: string, r: { name: string }) => {
    const found = resourceToTools(r as Parameters<typeof resourceToTools>[0]).find(
      (t) => t.name === tool,
    );
    if (!found) throw new Error(`tool ${tool} not generated`);
    return Object.keys(found.inputSchema ?? {});
  };

  it("from the adapter's generated bodies (no fieldRules)", () => {
    const repo = new Repository<IVault>(Vault);
    const r = defineResource({
      name: "vaultb",
      prefix: "/vaultbs",
      adapter: Object.assign(createMongooseAdapter(Vault, repo), {
        hiddenFieldPaths: () => [...STORE_HIDDEN],
      }),
      tenantField: false,
      permissions: { create: allowPublic(), update: allowPublic() },
    });
    for (const tool of ["vaultb_create", "vaultb_update"]) {
      const keys = keysOf(tool, r);
      expect(keys).toContain("name");
      expect(keys).not.toContain("secret");
      expect(keys).not.toContain("trail");
    }
  });

  it("from declared fieldRules that name a store-hidden path", () => {
    const repo = new Repository<IVault>(Vault);
    const r = defineResource({
      name: "vaultc",
      prefix: "/vaultcs",
      adapter: Object.assign(createMongooseAdapter(Vault, repo), {
        hiddenFieldPaths: () => [...STORE_HIDDEN],
      }),
      tenantField: false,
      schemaOptions: { fieldRules: { name: { type: "string" }, secret: { type: "string" } } },
      permissions: { create: allowPublic(), update: allowPublic() },
    });
    for (const tool of ["vaultc_create", "vaultc_update"]) {
      const keys = keysOf(tool, r);
      expect(keys).toContain("name");
      expect(keys).not.toContain("secret");
    }
  });
});
