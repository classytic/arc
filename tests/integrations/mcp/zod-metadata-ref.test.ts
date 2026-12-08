/**
 * A tool input field that is a Zod schema registered with `.meta({ id })` is advertised once,
 * under `$defs`, and referenced from every field that uses it.
 */

import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { createMcpServer, defineTool } from "../../../src/integrations/mcp/index.js";
import { connectMcpTestClient } from "../../../src/integrations/mcp/testing.js";

const Address = z.object({ city: z.string(), zip: z.string() }).meta({ id: "McpAddress" });

const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

describe("MCP tool input — registered Zod ids", () => {
  it("lists the id once under $defs and references it", async () => {
    const server = await createMcpServer({
      name: "meta",
      tools: [
        defineTool("ship", {
          description: "Ship",
          input: { from: Address, to: Address },
          handler: async ({ to }) => ({ content: [{ type: "text", text: to.city }] }),
        }),
      ],
    });
    const { client, close } = await connectMcpTestClient(server);
    closers.push(close);
    const [tool] = (await client.listTools()).tools;
    const schema = tool?.inputSchema as {
      properties: Record<string, unknown>;
      $defs?: Record<string, unknown>;
    };
    expect(schema.$defs?.McpAddress).toMatchObject({ type: "object", required: ["city", "zip"] });
    expect(schema.properties.from).toEqual({ $ref: "#/$defs/McpAddress" });
    expect(schema.properties.to).toEqual({ $ref: "#/$defs/McpAddress" });
    const result = await client.callTool({
      name: "ship",
      arguments: { from: { city: "Dhaka", zip: "1" }, to: { city: "Khulna", zip: "9" } },
    });
    expect(result.content).toEqual([{ type: "text", text: "Khulna" }]);
  });
});
