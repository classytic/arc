/**
 * MCP tools key an anonymous caller the way HTTP does: by arc's client address. mcpPlugin hands
 * the address to the per-request server (a client cannot set it), and the tool rate limit keys
 * an anonymous session by it, so two anonymous agents behind one proxy get two budgets.
 */
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import type { ResourceDefinition } from "../../../src/core/defineResource.js";
import { defineTool } from "../../../src/integrations/mcp/index.js";
import { mcpPlugin } from "../../../src/integrations/mcp/mcpPlugin.js";
import { resourceToTools } from "../../../src/integrations/mcp/resourceToTools.js";
import { allowPublic } from "../../../src/permissions/index.js";
import {
  compileTrustedProxies,
  installClientAddressResolver,
} from "../../../src/scope/clientAddress.js";

const whereami = defineTool("whereami", {
  description: "Echo the caller's address",
  handler: async (_input, ctx) => ({
    content: [{ type: "text", text: JSON.stringify({ address: ctx.clientAddress ?? null }) }],
  }),
});

let app: FastifyInstance | undefined;
const clients: Client[] = [];
afterEach(async () => {
  for (const c of clients.splice(0)) await c.close();
  await app?.close();
  app = undefined;
});

describe("mcpPlugin: the tool sees arc's client address", () => {
  it("resolved from a trusted proxy hop; a client-sent address header is overwritten", async () => {
    app = Fastify({ logger: false });
    installClientAddressResolver(app, compileTrustedProxies({ cidrs: ["loopback"] }));
    await app.register(mcpPlugin, { resources: [], extraTools: [whereami], auth: false });
    const address = await app.listen({ port: 0, host: "127.0.0.1" });
    const client = new Client({ name: "agent", version: "1.0.0" });
    clients.push(client);
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${address}/mcp`), {
        requestInit: {
          headers: { "x-forwarded-for": "203.0.113.7", "x-arc-mcp-client-address": "6.6.6.6" },
        },
      }),
    );
    const result = await client.callTool({ name: "whereami", arguments: {} });
    const text = (result.content as Array<{ text: string }>)[0]?.text ?? "";
    expect(JSON.parse(text)).toEqual({ address: "203.0.113.7" });
  });
});

describe("MCP tool rate limit keys an anonymous caller by its address", () => {
  const resource = {
    name: "item",
    displayName: "Item",
    tag: "Item",
    prefix: "/items",
    controller: { list: async () => ({ data: [] }) },
    tenantField: false,
    schemaOptions: {},
    permissions: { list: allowPublic() },
    rateLimit: { max: 1, timeWindow: "1 minute" },
    routes: [],
    middlewares: {},
    customSchemas: {},
    events: {},
    _appliedPresets: [],
    _pendingHooks: [],
  } as unknown as ResourceDefinition;

  it("two anonymous addresses get two budgets; one address is still limited", async () => {
    const list = resourceToTools(resource).find((t) => t.name === "item_list");
    if (!list) throw new Error("item_list was not generated");
    const call = (clientAddress: string) =>
      list.handler({}, { session: null, log: async () => {}, extra: {}, clientAddress });
    const answers = [];
    for (const address of ["203.0.113.1", "203.0.113.2", "203.0.113.1"])
      answers.push((await call(address)).isError === true);
    expect(answers).toEqual([false, false, true]);
  });
});
