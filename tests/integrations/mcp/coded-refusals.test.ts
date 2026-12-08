/**
 * An MCP refusal carries a coded `ErrorContract` in `structuredContent`, and
 * `arc://schemas/{name}` tells the caller which operations it may call.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import type { ResourceDefinition } from "../../../src/core/defineResource.js";
import {
  type AuthRef,
  bridgeToMcp,
  createMcpServer,
  defineTool,
  denied,
  guard,
  requireAuth,
  requireOrg,
  requireOrgId,
  requireRole,
} from "../../../src/integrations/mcp/index.js";
import { resourceToTools } from "../../../src/integrations/mcp/resourceToTools.js";
import { registerSchemaResources } from "../../../src/integrations/mcp/schemaResources.js";
import { connectMcpTestClient } from "../../../src/integrations/mcp/testing.js";
import type { McpAuthResult, ToolContext } from "../../../src/integrations/mcp/types.js";
import {
  allowPublic,
  denyAll,
  requireAuth as requireAuthPermission,
  requireOrgMembership,
  requireRoles,
} from "../../../src/permissions/index.js";

const open: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of open.splice(0)) await close();
});

function ctx(session: ToolContext["session"]): ToolContext {
  return { session, log: async () => {}, extra: {} };
}

const pass = async () => ({ content: [{ type: "text" as const, text: "ok" }] });

describe("denied()", () => {
  it("defaults to arc.forbidden with the contract in structuredContent", () => {
    const result = denied("Not allowed");
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toEqual({
      code: "arc.forbidden",
      message: "Not allowed",
      status: 403,
    });
    expect(JSON.parse((result.content[0] as { text: string }).text)).toEqual(
      result.structuredContent,
    );
  });

  it("takes an explicit refusal code", () => {
    expect(denied("Sign in", "arc.unauthorized").structuredContent).toEqual({
      code: "arc.unauthorized",
      message: "Sign in",
      status: 401,
    });
  });
});

describe("built-in guards refuse with a code", () => {
  const cases: Array<[string, Parameters<typeof guard>[0], McpAuthResult | null, string]> = [
    ["requireAuth, no session", requireAuth, null, "arc.unauthorized"],
    ["requireAuth, anonymous", requireAuth, { userId: "anonymous" }, "arc.unauthorized"],
    ["requireRole, no session", requireRole("admin"), null, "arc.unauthorized"],
    [
      "requireRole, wrong role",
      requireRole("admin"),
      { userId: "u1", roles: ["user"] },
      "arc.forbidden",
    ],
    ["requireOrg, no org", requireOrg, { userId: "u1" }, "arc.org.selection_required"],
    [
      "requireOrgId, other org",
      requireOrgId("org-x"),
      { userId: "u1", organizationId: "org-y" },
      "arc.org.access_denied",
    ],
  ];

  for (const [name, g, session, code] of cases) {
    it(name, async () => {
      const result = await guard(g as never, pass)({}, ctx(session));
      expect(result.isError).toBe(true);
      expect((result.structuredContent as { code: string }).code).toBe(code);
    });
  }

  it("a string from a custom guard refuses as arc.forbidden", async () => {
    const result = await guard(() => "closed", pass)({}, ctx({ userId: "u1" }));
    expect(result.structuredContent).toMatchObject({ code: "arc.forbidden", message: "closed" });
  });

  it("a denied custom tool carries structuredContent.code over the MCP wire", async () => {
    const authRef: AuthRef = { current: { userId: "u1", roles: ["viewer"] } };
    const server = await createMcpServer(
      {
        name: "refusals",
        tools: [
          defineTool("admin_action", {
            description: "Admin only",
            handler: guard(requireAuth, requireRole("admin"), pass),
          }),
        ],
      },
      authRef,
    );
    const { client, close } = await connectMcpTestClient(server);
    open.push(close);

    const forbidden = await client.callTool({ name: "admin_action", arguments: {} });
    expect(forbidden.isError).toBe(true);
    expect(forbidden.structuredContent).toMatchObject({ code: "arc.forbidden", status: 403 });

    authRef.current = null;
    const unauthorized = await client.callTool({ name: "admin_action", arguments: {} });
    expect(unauthorized.structuredContent).toMatchObject({
      code: "arc.unauthorized",
      status: 401,
    });
  });

  it("bridgeToMcp refuses an anonymous caller as arc.unauthorized", async () => {
    const tool = bridgeToMcp({
      name: "bridged",
      description: "bridged",
      inputSchema: {},
      buildTool: () => ({ execute: async () => ({ ok: true }) }),
    });
    const result = await tool.handler({}, ctx(null));
    expect(result.structuredContent).toMatchObject({ code: "arc.unauthorized" });
  });
});

// ============================================================================
// arc://schemas/{name} — callable per operation, for the current caller
// ============================================================================

function noteResource(): ResourceDefinition {
  return {
    name: "note",
    displayName: "Note",
    tag: "Note",
    prefix: "/notes",
    controller: {
      list: vi.fn().mockResolvedValue({ data: [] }),
      get: vi.fn().mockResolvedValue({ data: { _id: "1" } }),
      create: vi.fn().mockResolvedValue({ data: { _id: "2" } }),
      update: vi.fn().mockResolvedValue({ data: { _id: "1" } }),
      delete: vi.fn().mockResolvedValue({ data: { _id: "1" } }),
    },
    schemaOptions: { fieldRules: { title: { type: "string" } } },
    permissions: {
      list: allowPublic(),
      get: requireOrgMembership(),
      create: requireRoles(["admin"]),
      update: requireAuthPermission(),
      delete: denyAll(),
    },
    routes: [],
    middlewares: {},
    disableDefaultRoutes: false,
    disabledRoutes: [],
    customSchemas: {},
    events: {},
    _appliedPresets: [],
    _pendingHooks: [],
  } as unknown as ResourceDefinition;
}

const ARGS: Record<string, Record<string, unknown>> = {
  list: {},
  get: { id: "1" },
  create: { title: "t" },
  update: { id: "1", title: "t" },
  delete: { id: "1" },
};

type Callable =
  | true
  | { decision: "deny"; code: string; reason: string }
  | { decision: "conditional"; reason: string };

async function connectAs(session: McpAuthResult | null) {
  const resource = noteResource();
  const tools = resourceToTools(resource);
  const authRef: AuthRef = { current: session };
  const { client, close } = await connectMcpTestClient(async () => {
    const server = await createMcpServer({ name: "callable", tools }, authRef);
    registerSchemaResources(server, [resource], undefined, authRef);
    return server;
  });
  open.push(close);
  return client;
}

describe("arc://schemas/{name} callable", () => {
  const callers: Array<[string, McpAuthResult | null]> = [
    ["anonymous", null],
    ["member", { userId: "m1", organizationId: "org-1", orgRoles: ["member"] }],
    ["admin", { userId: "a1", roles: ["admin"] }],
  ];

  const seen = { allow: 0, deny: 0 };

  for (const [label, session] of callers) {
    it(`matches the call outcome for ${label}`, async () => {
      const client = await connectAs(session);
      const read = await client.readResource({ uri: "arc://schemas/note" });
      const body = JSON.parse((read.contents[0] as { text: string }).text) as {
        operations: Array<{ id: string; tool: string }>;
        callable: Record<string, Callable>;
      };
      expect(Object.keys(body.callable).sort()).toEqual(body.operations.map((o) => o.id).sort());

      for (const { id: op, tool } of body.operations) {
        const verdict = body.callable[op];
        const call = await client.callTool({ name: tool, arguments: ARGS[op] ?? {} });
        if (verdict === true) {
          seen.allow++;
          expect(call.isError, `${label} ${op}`).toBeFalsy();
        } else if (verdict.decision === "deny") {
          seen.deny++;
          expect(call.isError, `${label} ${op}`).toBe(true);
          expect((call.structuredContent as { code: string }).code, `${label} ${op}`).toBe(
            verdict.code,
          );
        }
      }
    });
  }

  it("decides statically for every caller kind", () => {
    expect(seen.allow).toBeGreaterThan(0);
    expect(seen.deny).toBeGreaterThan(0);
  });

  it("states the anonymous verdicts exactly", async () => {
    const client = await connectAs(null);
    const read = await client.readResource({ uri: "arc://schemas/note" });
    const { callable } = JSON.parse((read.contents[0] as { text: string }).text) as {
      callable: Record<string, Callable>;
    };
    expect(callable.list).toBe(true);
    for (const op of ["get", "create", "update", "delete"]) {
      expect(callable[op], op).toMatchObject({ decision: "deny", code: "arc.unauthorized" });
    }
  });

  it("states the admin verdicts exactly", async () => {
    const client = await connectAs({ userId: "a1", roles: ["admin"] });
    const read = await client.readResource({ uri: "arc://schemas/note" });
    const { callable } = JSON.parse((read.contents[0] as { text: string }).text) as {
      callable: Record<string, Callable>;
    };
    expect(callable.create).toBe(true);
    expect(callable.delete).toMatchObject({ decision: "deny", code: "arc.forbidden" });
    expect(callable.update).toMatchObject({ decision: "conditional" });
  });
});
