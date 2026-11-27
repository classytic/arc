/**
 * Parity that holds only through the SDK's own validation, so every call here goes
 * through a real 2026-07-28 client over `createMcpHandler`: strict action schemas,
 * a custom route's `config.idempotency`, and `structuredContent` on every result.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import type { ResourceDefinition } from "../../../src/core/defineResource.js";
import { MemoryIdempotencyStore } from "../../../src/idempotency/stores/memory.js";
import { createMcpServer } from "../../../src/integrations/mcp/createMcpServer.js";
import { resourceToTools } from "../../../src/integrations/mcp/resourceToTools.js";
import {
  type ConnectedMcpTestClient,
  connectMcpTestClient,
} from "../../../src/integrations/mcp/testing.js";
import { allowPublic } from "../../../src/permissions/index.js";

const PUBLIC_CRUD = {
  list: allowPublic(),
  get: allowPublic(),
  create: allowPublic(),
  update: allowPublic(),
  delete: allowPublic(),
};

function resource(overrides: Partial<ResourceDefinition>): ResourceDefinition {
  return {
    name: "payment",
    displayName: "Payment",
    tag: "Payment",
    prefix: "/payments",
    permissions: PUBLIC_CRUD,
    routes: [],
    middlewares: {},
    disabledRoutes: ["list", "get", "create", "update", "delete"],
    _appliedPresets: [],
    _pendingHooks: [],
    ...overrides,
  } as unknown as ResourceDefinition;
}

let connected: ConnectedMcpTestClient | undefined;
afterEach(async () => {
  await connected?.close();
  connected = undefined;
});

async function serve(r: ResourceDefinition, wiring?: Parameters<typeof resourceToTools>[1]) {
  const tools = resourceToTools(r, wiring);
  connected = await connectMcpTestClient(() =>
    createMcpServer({ name: "wire", tools }, { current: { userId: "u1" } }),
  );
  return connected.client;
}

describe("MCP wire parity", () => {
  it("an action schema with additionalProperties:false refuses an unknown key on the wire", async () => {
    const handler = vi.fn(async (id: string, data: Record<string, unknown>) => ({ id, ...data }));
    const client = await serve(
      resource({
        actions: {
          charge: {
            handler,
            permissions: allowPublic(),
            schema: {
              type: "object",
              properties: { amount: { type: "number" } },
              additionalProperties: false,
            },
          },
        } as unknown as ResourceDefinition["actions"],
      }),
    );

    const refused = await client.callTool({
      name: "charge_payment",
      arguments: { id: "p1", amount: 5, sneaky: true },
    });
    expect(refused.isError).toBe(true);
    expect(handler).not.toHaveBeenCalled();

    const ok = await client.callTool({
      name: "charge_payment",
      arguments: { id: "p1", amount: 5 },
    });
    expect(ok.isError).toBeFalsy();
    expect(ok.structuredContent).toEqual({ id: "p1", amount: 5 });
  });

  it("a custom route's config.idempotency.required demands the key and replays the first result", async () => {
    let runs = 0;
    const client = await serve(
      resource({
        routes: [
          {
            method: "POST",
            path: "/settle",
            operation: "settle",
            permissions: allowPublic(),
            config: { idempotency: { required: true } },
            handler: async () => ({ data: { run: ++runs } }),
          },
        ] as unknown as ResourceDefinition["routes"],
      }),
      { wiring: { idempotencyStore: new MemoryIdempotencyStore() } },
    );

    const listed = await client.listTools();
    const settle = listed.tools.find((t) => t.name === "settle_payment");
    expect(settle?.inputSchema.required).toContain("_idempotencyKey");

    const keyless = await client.callTool({ name: "settle_payment", arguments: {} });
    expect(keyless.isError).toBe(true);
    expect(runs).toBe(0);

    const first = await client.callTool({
      name: "settle_payment",
      arguments: { _idempotencyKey: "k1" },
    });
    const replay = await client.callTool({
      name: "settle_payment",
      arguments: { _idempotencyKey: "k1" },
    });
    expect(first.structuredContent).toEqual({ run: 1 });
    expect(replay.structuredContent).toEqual({ run: 1 });
    expect(runs).toBe(1);
  });

  it("a route that requires a key refuses to build without an idempotency store", () => {
    expect(() =>
      resourceToTools(
        resource({
          routes: [
            {
              method: "POST",
              path: "/settle",
              permissions: allowPublic(),
              config: { idempotency: { required: true } },
              handler: async () => ({ data: {} }),
            },
          ] as unknown as ResourceDefinition["routes"],
        }),
      ),
    ).toThrow(/config\.idempotency\.required but no idempotency store/);
  });

  it("a tool error carries the ErrorContract as structuredContent", async () => {
    const client = await serve(
      resource({
        routes: [
          {
            method: "GET",
            path: "/locked",
            operation: "locked",
            permissions: () => ({ effect: "deny", reason: "nope" }),
            handler: async () => ({ data: {} }),
          },
        ] as unknown as ResourceDefinition["routes"],
      }),
    );
    const denied = await client.callTool({ name: "locked_payment", arguments: {} });
    expect(denied.isError).toBe(true);
    expect(denied.structuredContent).toMatchObject({ code: "arc.forbidden", status: 403 });
  });
});
