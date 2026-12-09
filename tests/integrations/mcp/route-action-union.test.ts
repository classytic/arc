/**
 * A custom action-router route (`POST /:id/action`, body a union discriminated by a literal `action`)
 * bridges to MCP as one tool per action, `<resource>_<action>`, input `{ id, ...that action's body }`,
 * calling the same route with `{ action, ...body }`. Any other body union beside `:id` still refuses
 * the tool build, naming the route.
 */

import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { defineResource } from "../../../src/core/defineResource.js";
import { MemoryIdempotencyStore } from "../../../src/idempotency/stores/index.js";
import { createMcpServer } from "../../../src/integrations/mcp/createMcpServer.js";
import { resourceToTools } from "../../../src/integrations/mcp/resourceToTools.js";
import {
  type ConnectedMcpTestClient,
  connectMcpTestClient,
} from "../../../src/integrations/mcp/testing.js";
import type { PermissionCheck } from "../../../src/permissions/index.js";
import type { IRequestContext, RouteDefinition } from "../../../src/types/index.js";

const reviewBody = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("approve"), note: z.string().max(10).optional() }),
  z.strictObject({
    action: z.literal("reject"),
    reason: z.string().min(1),
    refused: z.boolean().optional(),
  }),
  z.strictObject({ action: z.literal("attach-document"), url: z.url() }),
]);

const calls: Array<{ id: unknown; body: unknown }> = [];
const permissionInputs: unknown[] = [];
const recordingPermission: PermissionCheck = ((ctx: { data?: unknown }) => {
  permissionInputs.push(ctx.data);
  return true;
}) as PermissionCheck;

function actionRoute(overrides: Partial<RouteDefinition> = {}): RouteDefinition {
  return {
    method: "POST",
    path: "/requests/:id/action",
    summary: "Review a request",
    permissions: recordingPermission,
    schema: { params: z.strictObject({ id: z.string().min(1) }), body: reviewBody },
    handler: async (ctx: IRequestContext) => {
      const body = reviewBody.parse(ctx.body);
      calls.push({ id: ctx.params.id, body });
      return { data: { id: ctx.params.id, action: body.action } };
    },
    ...overrides,
  } as RouteDefinition;
}

function resourceWith(routes: RouteDefinition[]) {
  return defineResource({
    name: "leave-review",
    prefix: "/leave",
    customRoutesOnly: true,
    routes,
  });
}

let conn: ConnectedMcpTestClient | undefined;
afterEach(async () => {
  calls.length = 0;
  permissionInputs.length = 0;
  await conn?.close();
  conn = undefined;
});

const isError = (result: unknown) => (result as { isError?: boolean }).isError === true;

describe("custom action-router route → one MCP tool per action", () => {
  it("emits <resource>_<action> tools with { id, ...body } and calls the route with { action, ...body }", async () => {
    const tools = resourceToTools(resourceWith([actionRoute()]));
    expect(tools.map((t) => t.name).sort()).toEqual([
      "leave-review_approve",
      "leave-review_attach-document",
      "leave-review_reject",
    ]);
    for (const t of tools) expect(t.source).toBe("route:leave-review:POST /requests/:id/action");

    const server = await createMcpServer({ name: "t", tools });
    conn = await connectMcpTestClient(server);
    const { tools: listed } = await conn.client.listTools();
    const reject = listed.find((t) => t.name === "leave-review_reject");
    expect(Object.keys(reject?.inputSchema.properties ?? {}).sort()).toEqual([
      "id",
      "reason",
      "refused",
    ]);
    expect(reject?.inputSchema.required).toEqual(expect.arrayContaining(["id", "reason"]));

    const ok = await conn.client.callTool({
      name: "leave-review_reject",
      arguments: { id: "r1", reason: "overlap" },
    });
    expect(isError(ok)).toBe(false);
    expect(calls).toEqual([{ id: "r1", body: { action: "reject", reason: "overlap" } }]);
    // The route's permission sees the action it is deciding on.
    expect(permissionInputs.at(-1)).toMatchObject({ action: "reject", reason: "overlap" });
  });

  it("each tool validates its own action's body, strictly", async () => {
    const server = await createMcpServer({
      name: "t",
      tools: resourceToTools(resourceWith([actionRoute()])),
    });
    conn = await connectMcpTestClient(server);
    const call = (name: string, args: Record<string, unknown>) =>
      conn?.client.callTool({ name, arguments: args });

    expect(isError(await call("leave-review_reject", { id: "r1" }))).toBe(true);
    expect(isError(await call("leave-review_approve", { id: "r1", note: "x".repeat(11) }))).toBe(
      true,
    );
    expect(isError(await call("leave-review_approve", { id: "r1", reason: "other arm" }))).toBe(
      true,
    );
    // The tool names the action; the caller cannot switch it.
    expect(isError(await call("leave-review_approve", { id: "r1", action: "reject" }))).toBe(true);
    expect(isError(await call("leave-review_attach-document", { id: "r1", url: "nope" }))).toBe(
      true,
    );
    expect(isError(await call("leave-review_approve", { reason: "no id" }))).toBe(true);
    expect(calls).toEqual([]);

    expect(isError(await call("leave-review_approve", { id: "r2" }))).toBe(false);
    expect(calls).toEqual([{ id: "r2", body: { action: "approve" } }]);
  });

  it("mcp: false keeps the whole action router off MCP", () => {
    expect(resourceToTools(resourceWith([actionRoute({ mcp: false })]))).toEqual([]);
  });

  it("a body union that is not an action discriminator still refuses, naming the route", () => {
    const notActions = z.union([
      z.strictObject({ kind: z.literal("a"), x: z.string() }),
      z.strictObject({ kind: z.literal("b"), y: z.string() }),
    ]);
    expect(() =>
      resourceToTools(
        resourceWith([
          actionRoute({
            path: "/requests/:id/other",
            schema: { body: notActions },
          }),
        ]),
      ),
    ).toThrow(/Route 'POST \/requests\/:id\/other'.*literal `action`.*mcpHandler.*mcp: false/s);
  });
});

describe("an id-less union body with a required idempotency key", () => {
  const bulkBody = z.union([
    z.strictObject({ inputs: z.array(z.string()).min(1) }),
    z.strictObject({ rule: z.strictObject({ percent: z.number().positive() }) }),
  ]);
  const bulkRoute = {
    method: "POST",
    path: "/bulk",
    permissions: recordingPermission,
    config: { idempotency: { required: true } },
    schema: { body: bulkBody },
    handler: async (ctx: IRequestContext) => {
      calls.push({ id: undefined, body: bulkBody.parse(ctx.body) });
      return { data: { ok: true } };
    },
  } as RouteDefinition;

  it("carries the key on every arm, each arm still strict", async () => {
    const tools = resourceToTools(resourceWith([bulkRoute]), {
      wiring: { idempotencyStore: new MemoryIdempotencyStore({ ttlMs: 60_000 }) },
    });
    const server = await createMcpServer({ name: "t", tools });
    conn = await connectMcpTestClient(server);
    const call = (args: Record<string, unknown>) =>
      conn?.client.callTool({ name: tools[0]?.name ?? "", arguments: args });

    expect(isError(await call({ inputs: ["a"] }))).toBe(true); // no key
    expect(isError(await call({ inputs: ["a"], _idempotencyKey: "k1", extra: 1 }))).toBe(true);
    expect(
      isError(await call({ inputs: ["a"], rule: { percent: 1 }, _idempotencyKey: "k1" })),
    ).toBe(true);
    expect(calls).toEqual([]);
    expect(isError(await call({ rule: { percent: 5 }, _idempotencyKey: "k2" }))).toBe(false);
    expect(calls).toEqual([{ id: undefined, body: { rule: { percent: 5 } } }]);
  });
});
