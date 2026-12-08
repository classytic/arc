/**
 * An action handler reads the same `RequestScope` union over HTTP and over MCP, so the
 * scope accessors (`getOrgId`, `getUserId`, `isMember`) answer identically on both.
 */

import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { defineResource } from "../../../src/core/defineResource.js";
import { createApp } from "../../../src/factory/createApp.js";
import { mcpPlugin } from "../../../src/integrations/mcp/mcpPlugin.js";
import { requireOrgMembership } from "../../../src/permissions/index.js";
import type { RequestScope } from "../../../src/scope/types.js";
import { getOrgId, getUserId, isMember } from "../../../src/scope/types.js";

const TOKEN = "org-a-member";
const identity = { userId: "u1", organizationId: "org-a", roles: [], orgRoles: ["admin"] };

/** What the handler sees: the accessors' answers, or a 404-style refusal when there is no org. */
function readScope(req: unknown) {
  const scope = (req as { scope?: RequestScope }).scope;
  const orgId = scope ? getOrgId(scope) : undefined;
  if (!orgId) {
    const err = new Error("organization not found") as Error & { statusCode: number };
    err.statusCode = 404;
    throw err;
  }
  return {
    kind: scope?.kind,
    orgId,
    userId: scope ? getUserId(scope) : undefined,
    member: scope ? isMember(scope) : false,
  };
}

const widget = defineResource({
  name: "widget",
  tenantField: false,
  crud: false,
  actions: {
    whoami: {
      id: false,
      permissions: requireOrgMembership(),
      handler: async (_id, _data, req) => readScope(req),
    },
    inspect: {
      permissions: requireOrgMembership(),
      handler: async (_id, _data, req) => readScope(req),
    },
  },
});

let app: FastifyInstance;
let base: string;

beforeAll(async () => {
  app = await createApp({
    preset: "testing",
    logger: false,
    auth: {
      type: "authenticator",
      authenticate: async (req: FastifyRequest, reply: FastifyReply) => {
        if (req.headers.authorization !== `Bearer ${TOKEN}`)
          return reply.code(401).send({ error: "unauthorized" });
        const r = req as FastifyRequest & { user?: unknown; scope?: RequestScope };
        r.user = {
          id: identity.userId,
          _id: identity.userId,
          organizationId: identity.organizationId,
        };
        r.scope = {
          kind: "member",
          userId: identity.userId,
          userRoles: identity.roles,
          organizationId: identity.organizationId,
          orgRoles: identity.orgRoles,
        };
      },
    },
    resources: [widget],
    plugins: async (f) => {
      await f.register(mcpPlugin, {
        resources: [widget],
        auth: async (headers: Record<string, string | undefined>) =>
          headers.authorization === `Bearer ${TOKEN}` ? identity : null,
      });
    },
  } as Parameters<typeof createApp>[0]);
  await app.listen({ port: 0, host: "127.0.0.1" });
  const address = app.server.address();
  base = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
});

afterAll(async () => {
  await app?.close();
});

async function overHttp(path: string, action: string) {
  const res = await fetch(`${base}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify({ action }),
  });
  const body = (await res.json()) as Record<string, unknown>;
  return { status: res.status, data: (body.data ?? body) as Record<string, unknown> };
}

async function overMcp(tool: string, args: Record<string, unknown>) {
  const { Client, StreamableHTTPClientTransport } = await import("@modelcontextprotocol/client");
  const client = new Client({ name: "scope-parity", version: "1.0.0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${TOKEN}` } },
    }),
  );
  try {
    const r = await client.callTool({ name: tool, arguments: args });
    return { isError: r.isError === true, data: r.structuredContent as Record<string, unknown> };
  } finally {
    await client.close();
  }
}

describe("action scope parity: HTTP and MCP hand the handler the same RequestScope", () => {
  const expected = { kind: "member", orgId: "org-a", userId: "u1", member: true };

  it("an id-less org-scoped action answers the same on both transports", async () => {
    const http = await overHttp("/widgets/action", "whoami");
    expect(http.status).toBe(200);
    expect(http.data).toEqual(expected);

    const mcp = await overMcp("widget_whoami", {});
    expect(mcp.isError).toBe(false);
    expect(mcp.data).toEqual(http.data);
  });

  it("an id-bound org-scoped action answers the same on both transports", async () => {
    const http = await overHttp("/widgets/w1/action", "inspect");
    expect(http.status).toBe(200);
    expect(http.data).toEqual(expected);

    const mcp = await overMcp("widget_inspect", { id: "w1" });
    expect(mcp.isError).toBe(false);
    expect(mcp.data).toEqual(http.data);
  });
});
