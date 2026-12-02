#!/usr/bin/env node
/**
 * MCP E2E Test — validates MCP plugin works end-to-end with a real MongoDB
 * and the shipped MCP test harness (no Claude CLI dependency). Everything
 * speaks protocol 2026-07-28, the only revision arc serves.
 *
 * Usage:
 *   node scripts/mcp-e2e.mjs               # uses localhost:27017
 *   MONGODB_URI=... node scripts/mcp-e2e.mjs  # custom URI
 *
 * Exits 0 on success, 1 on failure. Safe to run in CI.
 */

import mongoose from "mongoose";
import { Repository, QueryParser } from "@classytic/mongokit";

let failures = 0;
let server;

function assert(label, condition, detail) {
  if (condition) {
    console.log(`  [pass] ${label}`);
  } else {
    console.log(`  [FAIL] ${label}${detail ? `: ${detail}` : ""}`);
    failures++;
  }
}

async function cleanup() {
  try { await mongoose.connection.dropDatabase(); } catch {}
  try { await mongoose.disconnect(); } catch {}
}

process.on("unhandledRejection", async (err) => {
  console.error("Unhandled rejection:", err);
  await cleanup();
  process.exit(1);
});

try {
  const uri = process.env.MONGODB_URI || "mongodb://localhost:27017/arc_mcp_e2e_script";
  await mongoose.connect(uri);

  console.log("=== Arc MCP E2E Test ===\n");

  // ── Setup: Model + Resource ──
  const { createApp } = await import("../dist/factory/index.mjs");
  const { defineResource } = await import("../dist/core/index.mjs");
  // From the KIT, not arc. Arc 2.12 removed `src/adapters/` entirely — every
  // kit-specific adapter ships from its own package, and arc consumes only the
  // `@classytic/repo-core` contract. This import kept pointing at the deleted
  // path, so the CI step below has been dying at module-resolution since 2.12
  // without exercising a single assertion.
  const { createMongooseAdapter } = await import("@classytic/mongokit/adapter");
  const { BaseController } = await import("../dist/core/index.mjs");
  const { allowPublic } = await import("../dist/permissions/index.mjs");
  const { mcpPlugin, defineTool } = await import("../dist/integrations/mcp/index.mjs");

  const Schema = new mongoose.Schema(
    { name: { type: String, required: true }, price: Number, category: String },
    { timestamps: true },
  );
  const Model = mongoose.models.McpE2E || mongoose.model("McpE2E", Schema);
  const repo = new Repository(Model);
  const qp = new QueryParser({
    allowedFilterFields: ["category", "name"],
    allowedOperators: ["eq", "ne", "in"],
    allowedSortFields: ["name", "price"],
  });

  const resource = defineResource({
    name: "item",
    displayName: "Item",
    adapter: createMongooseAdapter({ model: Model, repository: repo }),
    controller: new BaseController(repo, { resourceName: "item", queryParser: qp, tenantField: false }),
    queryParser: qp,
    permissions: { list: allowPublic(), get: allowPublic(), create: allowPublic(), update: allowPublic(), delete: allowPublic() },
  });

  const statusTool = defineTool("server_status", {
    description: "Get server status",
    annotations: { readOnlyHint: true },
    handler: async () => ({
      content: [{ type: "text", text: JSON.stringify({ ok: true }) }],
    }),
  });

  // ── Seed ──
  await Model.deleteMany({});
  await Model.create([
    { name: "Widget", price: 10, category: "gadgets" },
    { name: "Book", price: 25, category: "reading" },
    { name: "Lamp", price: 50, category: "gadgets" },
  ]);

  // ── App ──
  const resources = [resource];
  const app = await createApp({
    preset: "testing", auth: false, logger: false,
    helmet: false, cors: false, rateLimit: false, underPressure: false,
    plugins: async (f) => {
      await f.register(resource.toPlugin());
      await f.register(mcpPlugin, {
        resources,
        auth: false,
        extraTools: [statusTool],
      });
    },
  });
  await app.ready();

  // ── 1. Health endpoint ──
  console.log("[1/6] Health endpoint...");
  const health = await app.inject({ method: "GET", url: "/mcp/health" });
  const hBody = JSON.parse(health.body);
  assert("status ok", hBody.status === "ok");
  assert("tools count", hBody.tools === 6, `got ${hBody.tools}`);
  assert("protocol 2026-07-28", hBody.protocolVersion === "2026-07-28");

  // ── 2. MCP server/discover via JSON-RPC; a 2025 initialize is served ──
  console.log("\n[2/6] MCP server/discover...");
  const rpcHeaders = { "content-type": "application/json", accept: "application/json, text/event-stream" };
  const discoverResp = await app.inject({
    method: "POST", url: "/mcp",
    headers: { ...rpcHeaders, "mcp-protocol-version": "2026-07-28", "mcp-method": "server/discover" },
    payload: {
      jsonrpc: "2.0", id: 1, method: "server/discover",
      params: { _meta: {
        "io.modelcontextprotocol/protocolVersion": "2026-07-28",
        "io.modelcontextprotocol/clientInfo": { name: "test", version: "1.0" },
        "io.modelcontextprotocol/clientCapabilities": {},
      } },
    },
  });
  assert("discover 200", discoverResp.statusCode === 200, `got ${discoverResp.statusCode}`);
  const initResp = await app.inject({
    method: "POST", url: "/mcp", headers: rpcHeaders,
    payload: { jsonrpc: "2.0", id: 2, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "1.0" } } },
  });
  assert(
    "2025 initialize answered in its own revision, no session",
    initResp.statusCode === 200 && initResp.headers["mcp-session-id"] === undefined && initResp.body.includes('"protocolVersion":"2025-11-25"'),
    `got ${initResp.statusCode}`,
  );

  // ── 3. Tool calls over the shipped harness ──
  //
  // Uses `connectMcpTestClient` from dist, so this smoke run also exercises the
  // harness arc publishes at `@classytic/arc/mcp/testing` rather than a private
  // copy of the connect dance.
  console.log("\n[3/6] Tool calls over the in-memory harness...");
  const { createMcpServer } = await import("../dist/integrations/mcp/index.mjs");
  const { resourceToTools } = await import("../dist/integrations/mcp/index.mjs");
  const { connectMcpTestClient } = await import("../dist/integrations/mcp/testing.mjs");

  const tools = resourceToTools(resource);
  tools.push(statusTool);
  const authRef = { current: { userId: "test" } };
  server = await createMcpServer({ name: "e2e", version: "1.0.0", tools }, authRef);

  const { client, close: closeMcp } = await connectMcpTestClient(server);

  const toolList = await client.listTools();
  assert("tool count", toolList.tools.length === 6, `got ${toolList.tools.length}`);

  // ── 4. CRUD via MCP ──
  console.log("\n[4/6] CRUD operations...");
  const listResult = await client.callTool({ name: "list_items", arguments: {} });
  const listData = JSON.parse(listResult.content[0].text);
  assert("list returns 3", listData.data?.length === 3, `got ${listData.data?.length}`);

  const createResult = await client.callTool({ name: "create_item", arguments: { name: "Pen", price: 5, category: "office" } });
  const createParsed = JSON.parse(createResult.content[0].text);
  const created = createParsed.data ?? createParsed;
  assert("create succeeds", !!created._id, "no _id");

  const getResult = await client.callTool({ name: "get_item", arguments: { id: created._id } });
  const getParsed = JSON.parse(getResult.content[0].text);
  const got = getParsed.data ?? getParsed;
  assert("get by id", got.name === "Pen");

  const updateResult = await client.callTool({ name: "update_item", arguments: { id: created._id, name: "Fancy Pen" } });
  const updateParsed = JSON.parse(updateResult.content[0].text);
  const updated = updateParsed.data ?? updateParsed;
  assert("update name", updated.name === "Fancy Pen");

  const deleteResult = await client.callTool({ name: "delete_item", arguments: { id: created._id } });
  assert("delete succeeds", !deleteResult.isError);

  // ── 5. Filter via QueryParser ──
  console.log("\n[5/6] QueryParser filter integration...");
  const filterResult = await client.callTool({ name: "list_items", arguments: { category: "gadgets" } });
  const filtered = JSON.parse(filterResult.content[0].text);
  assert("filter by category", filtered.data?.length === 2, `got ${filtered.data?.length}`);

  // ── 6. Custom tool ──
  console.log("\n[6/6] Custom tool...");
  const statusResult = await client.callTool({ name: "server_status", arguments: {} });
  const status = JSON.parse(statusResult.content[0].text);
  assert("custom tool works", status.ok === true);

  // Closes the client AND the server side of the harness connection.
  await closeMcp();
  await app.close();
} catch (err) {
  console.error("\nFatal:", err);
  failures++;
} finally {
  await cleanup();
}

console.log(`\n=== MCP E2E ${failures === 0 ? "Passed" : `Failed (${failures})`} ===`);
process.exit(failures > 0 ? 1 : 0);
