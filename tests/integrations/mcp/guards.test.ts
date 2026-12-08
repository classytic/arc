/**
 * MCP Guard Tests
 *
 * Tests permission helpers for custom MCP tools:
 * - Check functions (isAuthenticated, hasOrg, getUserId, etc.)
 * - Guard factories (requireAuth, requireOrg, requireRole, customGuard)
 * - guard() wrapper composability
 * - Integration with defineTool + createMcpServer
 */

import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  type AuthRef,
  createMcpServer,
  customGuard,
  defineTool,
  denied,
  getOrgId,
  getUserId,
  guard,
  hasOrg,
  isAuthenticated,
  isOrg,
  requireAuth,
  requireOrg,
  requireOrgId,
  requireRole,
} from "../../../src/integrations/mcp/index.js";
import { connectMcpTestClient } from "../../../src/integrations/mcp/testing.js";
import type { ToolContext } from "../../../src/integrations/mcp/types.js";

// ============================================================================
// Helpers
// ============================================================================

const AUTH_REQUIRED = { code: "arc.unauthorized", message: "Authentication required" };

function ctx(session: ToolContext["session"]): ToolContext {
  return {
    session,
    log: async () => {},
    extra: {},
  };
}

/** Connect over arc's shared harness (in memory); each connection closed after its test. */
const openMcpConnections: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of openMcpConnections.splice(0)) await close();
});

async function connectMcpClient(server: unknown) {
  const { client, close } = await connectMcpTestClient(server);
  openMcpConnections.push(close);
  return client;
}

// ============================================================================
// Check Functions
// ============================================================================

describe("Check functions", () => {
  it("isAuthenticated — true for real user", () => {
    expect(isAuthenticated(ctx({ userId: "u1" }))).toBe(true);
  });

  it("isAuthenticated — false for anonymous", () => {
    expect(isAuthenticated(ctx({ userId: "anonymous" }))).toBe(false);
  });

  it("isAuthenticated — false for null session", () => {
    expect(isAuthenticated(ctx(null))).toBe(false);
  });

  it("hasOrg — true when org present", () => {
    expect(hasOrg(ctx({ userId: "u1", organizationId: "org-1" }))).toBe(true);
  });

  it("hasOrg — false when no org", () => {
    expect(hasOrg(ctx({ userId: "u1" }))).toBe(false);
  });

  it("isOrg — matches specific org", () => {
    expect(isOrg(ctx({ userId: "u1", organizationId: "org-a" }), "org-a")).toBe(true);
    expect(isOrg(ctx({ userId: "u1", organizationId: "org-a" }), "org-b")).toBe(false);
  });

  it("getUserId — returns id for real user", () => {
    expect(getUserId(ctx({ userId: "u1" }))).toBe("u1");
  });

  it("getUserId — undefined for anonymous", () => {
    expect(getUserId(ctx({ userId: "anonymous" }))).toBeUndefined();
  });

  it("getOrgId — returns org", () => {
    expect(getOrgId(ctx({ userId: "u1", organizationId: "org-1" }))).toBe("org-1");
  });
});

// ============================================================================
// Denied Helper
// ============================================================================

describe("denied()", () => {
  it("returns isError CallToolResult", () => {
    const result = denied("Not allowed");
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toEqual({
      code: "arc.forbidden",
      message: "Not allowed",
      status: 403,
    });
  });
});

// ============================================================================
// Built-in Guards
// ============================================================================

describe("Built-in guards", () => {
  it("requireAuth — passes for authenticated", () => {
    expect(requireAuth(ctx({ userId: "u1" }))).toBeNull();
  });

  it("requireAuth — fails for anonymous", () => {
    expect(requireAuth(ctx({ userId: "anonymous" }))).toEqual(AUTH_REQUIRED);
  });

  it("requireAuth — fails for null session", () => {
    expect(requireAuth(ctx(null))).toEqual(AUTH_REQUIRED);
  });

  it("requireOrg — passes with org", () => {
    expect(requireOrg(ctx({ userId: "u1", organizationId: "org-1" }))).toBeNull();
  });

  it("requireOrg — fails without org", () => {
    expect(requireOrg(ctx({ userId: "u1" }))).toEqual({
      code: "arc.org.selection_required",
      message: "Organization context required",
    });
  });

  it("requireRole — passes when user has role", () => {
    const g = requireRole("admin");
    expect(g(ctx({ userId: "u1", roles: ["admin", "user"] }))).toBeNull();
  });

  it("requireRole — fails when user lacks role", () => {
    const g = requireRole("admin");
    expect(g(ctx({ userId: "u1", roles: ["user"] }))).toEqual({
      code: "arc.forbidden",
      message: "Required role: admin",
    });
  });

  it("requireRole — fails for unauthenticated", () => {
    const g = requireRole("admin");
    expect(g(ctx(null))).toEqual(AUTH_REQUIRED);
  });

  it("requireRole — multiple roles (any match)", () => {
    const g = requireRole("admin", "superadmin");
    expect(g(ctx({ userId: "u1", roles: ["superadmin"] }))).toBeNull();
    expect(g(ctx({ userId: "u1", roles: ["user"] }))).toMatchObject({ code: "arc.forbidden" });
  });

  it("requireOrgId — passes for matching org", () => {
    const g = requireOrgId("org-x");
    expect(g(ctx({ userId: "u1", organizationId: "org-x" }))).toBeNull();
  });

  it("requireOrgId — fails for wrong org", () => {
    const g = requireOrgId("org-x");
    expect(g(ctx({ userId: "u1", organizationId: "org-y" }))).toEqual({
      code: "arc.org.access_denied",
      message: "Access restricted to organization org-x",
    });
  });
});

// ============================================================================
// Custom Guard
// ============================================================================

describe("customGuard()", () => {
  it("passes when predicate returns true", async () => {
    const g = customGuard(() => true, "Blocked");
    expect(await g(ctx({ userId: "u1" }))).toBeNull();
  });

  it("fails when predicate returns false", async () => {
    const g = customGuard(() => false, "Not during maintenance");
    expect(await g(ctx({ userId: "u1" }))).toBe("Not during maintenance");
  });

  it("supports async predicates", async () => {
    const g = customGuard(async () => true, "Async blocked");
    expect(await g(ctx({ userId: "u1" }))).toBeNull();
  });
});

// ============================================================================
// guard() Wrapper — Composability
// ============================================================================

describe("guard() wrapper", () => {
  it("runs handler when all guards pass", async () => {
    const handler = guard(requireAuth, async (_input, _ctx) => ({
      content: [{ type: "text" as const, text: "success" }],
    }));

    const result = await handler({}, ctx({ userId: "u1" }));
    expect(result.isError).toBeFalsy();
    expect((result.content[0] as { text: string }).text).toBe("success");
  });

  it("rejects when first guard fails", async () => {
    const handler = guard(requireAuth, requireOrg, async () => ({
      content: [{ type: "text" as const, text: "should not reach" }],
    }));

    const result = await handler({}, ctx(null));
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject(AUTH_REQUIRED);
  });

  it("rejects when second guard fails", async () => {
    const handler = guard(requireAuth, requireOrg, async () => ({
      content: [{ type: "text" as const, text: "should not reach" }],
    }));

    const result = await handler({}, ctx({ userId: "u1" }));
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({ code: "arc.org.selection_required" });
  });

  it("composes multiple guards", async () => {
    const handler = guard(requireAuth, requireOrg, requireRole("admin"), async (_input, _ctx) => ({
      content: [{ type: "text" as const, text: "admin action done" }],
    }));

    // All pass
    const ok = await handler({}, ctx({ userId: "u1", organizationId: "org-1", roles: ["admin"] }));
    expect(ok.isError).toBeFalsy();

    // Missing role
    const noRole = await handler(
      {},
      ctx({ userId: "u1", organizationId: "org-1", roles: ["user"] }),
    );
    expect(noRole.isError).toBe(true);
    expect((noRole.content[0] as { text: string }).text).toContain("Required role");
  });
});

// ============================================================================
// Integration — guard + defineTool + createMcpServer
// ============================================================================

describe("Guard integration with createMcpServer", () => {
  it("guarded tool rejects unauthenticated via MCP client", async () => {
    const server = await createMcpServer({
      name: "test",
      tools: [
        defineTool("admin_action", {
          description: "Admin only action",
          handler: guard(requireAuth, requireOrg, async (_input, ctx) => ({
            content: [{ type: "text", text: `Done by ${ctx.session?.userId}` }],
          })),
        }),
      ],
    });

    const client = await connectMcpClient(server);

    // No authRef → session is null → guard rejects
    const result = await client.callTool({ name: "admin_action", arguments: {} });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({ ...AUTH_REQUIRED, status: 401 });
  });

  it("guarded tool passes with proper auth", async () => {
    const authRef: AuthRef = {
      current: { userId: "admin-1", organizationId: "org-x", roles: ["admin"] },
    };

    const server = await createMcpServer(
      {
        name: "test",
        tools: [
          defineTool("admin_action", {
            description: "Admin only",
            handler: guard(requireAuth, requireOrg, async (_input, ctx) => ({
              content: [
                {
                  type: "text",
                  text: `Done by ${ctx.session?.userId} in ${ctx.session?.organizationId}`,
                },
              ],
            })),
          }),
        ],
      },
      authRef,
    );

    const client = await connectMcpClient(server);
    const result = await client.callTool({ name: "admin_action", arguments: {} });

    expect(result.isError).toBeFalsy();
    expect((result.content[0] as { text: string }).text).toBe("Done by admin-1 in org-x");
  });

  it("role-guarded tool works end-to-end", async () => {
    const authRef: AuthRef = {
      current: { userId: "u1", organizationId: "org-1", roles: ["editor"] },
    };

    const server = await createMcpServer(
      {
        name: "test",
        tools: [
          defineTool("publish", {
            description: "Publish content",
            input: { title: z.string() },
            handler: guard(requireRole("editor", "admin"), async ({ title }, ctx) => ({
              content: [{ type: "text", text: `Published "${title}" by ${ctx.session?.userId}` }],
            })),
          }),
        ],
      },
      authRef,
    );

    const client = await connectMcpClient(server);

    // Editor can publish
    const ok = await client.callTool({ name: "publish", arguments: { title: "My Post" } });
    expect(ok.isError).toBeFalsy();
    expect((ok.content[0] as { text: string }).text).toContain("Published");

    // Switch to viewer — should be rejected
    authRef.current = { userId: "u2", organizationId: "org-1", roles: ["viewer"] };
    const rejected = await client.callTool({ name: "publish", arguments: { title: "Blocked" } });
    expect(rejected.isError).toBe(true);
    expect((rejected.content[0] as { text: string }).text).toContain("Required role");
  });
});
