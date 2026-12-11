/**
 * mcpPlugin registers no MCP SDK telemetry unless the host passes `openTelemetry: true`: the SDK
 * carries its own `@opentelemetry/api` (`~1.9.0`) beside the app's, so arc's tracing runs on the
 * app's copy alone. The opt-in case proves the detector sees MCP spans when they exist.
 */
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { context, propagation, trace } from "@opentelemetry/api";
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
  TracerProvider,
} from "@opentelemetry/sdk-trace";
import Fastify, { type FastifyInstance } from "fastify";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { defineTool } from "../../../src/integrations/mcp/index.js";
import { mcpPlugin } from "../../../src/integrations/mcp/mcpPlugin.js";

const MCP_SCOPE = "@modelcontextprotocol/server";
const exporter = new InMemorySpanExporter();
const provider = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] });

const ping = defineTool("ping", {
  description: "Answer pong",
  handler: async () => ({ content: [{ type: "text", text: "pong" }] }),
});

let app: FastifyInstance | undefined;
let client: Client | undefined;

beforeAll(() => {
  trace.setGlobalTracerProvider(provider);
});
afterAll(() => {
  trace.disable();
  context.disable();
  propagation.disable();
});
afterEach(async () => {
  await client?.close();
  await app?.close();
  client = undefined;
  app = undefined;
  exporter.reset();
});

/** Serves mcpPlugin with one tool, calls it over HTTP, and returns the scopes of every span recorded. */
async function scopesOfOneCall(openTelemetry: boolean | undefined): Promise<string[]> {
  app = Fastify({ logger: false });
  await app.register(mcpPlugin, {
    resources: [],
    extraTools: [ping],
    auth: false,
    ...(openTelemetry === undefined ? {} : { openTelemetry }),
  });
  const address = await app.listen({ port: 0, host: "127.0.0.1" });
  client = new Client({ name: "agent", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${address}/mcp`)));
  const result = await client.callTool({ name: "ping", arguments: {} });
  expect((result.content as Array<{ text: string }>)[0]?.text).toBe("pong");
  return exporter.getFinishedSpans().map((span) => span.instrumentationScope.name);
}

/** The version of `@opentelemetry/api` a package resolves from its own location. */
function otelApiVersionFrom(fromModule: string): string {
  const entry = createRequire(fromModule).resolve("@opentelemetry/api");
  let dir = dirname(entry);
  while (!dir.endsWith(join("@opentelemetry", "api"))) dir = dirname(dir);
  return (JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { version: string })
    .version;
}

describe("mcpPlugin and the MCP SDK's own OpenTelemetry", () => {
  it("the MCP server resolves an @opentelemetry/api copy of its own (the case this pins)", () => {
    const own = otelApiVersionFrom(createRequire(import.meta.url).resolve(MCP_SCOPE));
    const appCopy = otelApiVersionFrom(import.meta.url);
    expect(own).toMatch(/^1\.9\./);
    expect(appCopy).not.toBe(own);
  });

  it("by default a tool call records no MCP SDK span", async () => {
    expect(await scopesOfOneCall(undefined)).not.toContain(MCP_SCOPE);
  });

  it("`openTelemetry: false` records none either", async () => {
    expect(await scopesOfOneCall(false)).not.toContain(MCP_SCOPE);
  });

  it("the opt-in records MCP spans on the app's provider (the detector sees them)", async () => {
    expect(await scopesOfOneCall(true)).toContain(MCP_SCOPE);
  });
});
