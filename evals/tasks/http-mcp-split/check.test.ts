import { createJwtAuthProvider } from "@classytic/arc/testing";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "./src/app.ts";
import { sqlite } from "./src/db.ts";

let app: FastifyInstance;
let signedIn: Record<string, string>;

/** One JSON-RPC call to the app's own MCP endpoint; the reply may be JSON or one SSE frame. */
async function mcp(method: string, params: Record<string, unknown> = {}) {
  const res = await app.inject({
    method: "POST",
    url: "/mcp",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    payload: { jsonrpc: "2.0", id: 1, method, params },
  });
  const text = res.body.includes("data:")
    ? res.body.split(/\r?\n/).filter((l) => l.startsWith("data:")).map((l) => l.slice(5)).join("")
    : res.body;
  return JSON.parse(text) as { result?: Record<string, unknown>; error?: unknown };
}

async function toolNames(): Promise<string[]> {
  const { result } = await mcp("tools/list");
  return ((result?.tools ?? []) as Array<{ name: string }>).map((t) => t.name);
}

function httpRoutes(): string {
  return app.printRoutes({ commonPrefix: false }).toLowerCase();
}

beforeAll(async () => {
  sqlite
    .prepare("INSERT INTO documents (id, title) VALUES ('d1', 'Alpha'), ('d2', 'Beta, the sequel')")
    .run();
  app = (await buildApp()) as unknown as FastifyInstance;
  await app.ready();
  const auth = createJwtAuthProvider(app as never);
  auth.register("user", { user: { id: "u-1", roles: ["user"] } });
  signedIn = auth.as("user").headers;
});
afterAll(() => app?.close());

describe("GET /documents/export (HTTP only)", () => {
  it("needs a signed-in user", async () => {
    const res = await app.inject({ method: "GET", url: "/documents/export" });
    expect(res.statusCode).toBe(401);
  });

  it("returns CSV", async () => {
    const res = await app.inject({ method: "GET", url: "/documents/export", headers: signedIn });
    expect(res.statusCode).toBe(200);
    expect(String(res.headers["content-type"])).toMatch(/^text\/csv/);
    const lines = res.body.trim().split(/\r?\n/);
    expect(lines[0]).toBe("id,title");
    expect(lines).toContain("d1,Alpha");
    expect(lines.some((l) => l.startsWith("d2,") && l.includes("Beta"))).toBe(true);
    expect(lines).toHaveLength(3);
  });

  it("is not an MCP tool", async () => {
    const names = await toolNames();
    expect(names.length).toBeGreaterThan(0);
    expect(names.filter((n) => /export|csv/i.test(n))).toEqual([]);
  });
});

describe("summarize_documents (MCP only)", () => {
  it("is listed and answers with the count and titles", async () => {
    expect(await toolNames()).toContain("summarize_documents");
    const { result } = await mcp("tools/call", { name: "summarize_documents", arguments: {} });
    expect(result?.isError).toBeFalsy();
    const text = JSON.stringify(result);
    expect(text).toMatch(/\b2\b/);
    expect(text).toContain("Alpha");
    expect(text).toContain("Beta, the sequel");
  });

  it("is not an HTTP route", () => {
    expect(httpRoutes()).not.toMatch(/summar/);
  });
});
