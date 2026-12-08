/**
 * Every public entry point that takes a schema accepts a Zod Mini schema (`zod/mini`): arc types
 * them against `zod/v4/core`'s `$ZodType`, which Zod Classic and Zod Mini both extend.
 */

import type { FastifyReply, FastifyRequest } from "fastify";
import { afterEach, describe, expect, expectTypeOf, it } from "vitest";
import * as zm from "zod/mini";
import { defineAction } from "../../src/core/defineAction.js";
import { parsed, routeInput } from "../../src/core/routeInput.js";
import { createMcpServer, definePrompt, defineTool } from "../../src/integrations/mcp/index.js";
import { connectMcpTestClient } from "../../src/integrations/mcp/testing.js";
import { allowPublic } from "../../src/permissions/index.js";
import { toJsonSchema } from "../../src/utils/schemaConverter.js";

const Body = zm.object({ name: zm.string(), qty: zm._default(zm.number(), 1) });

const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

describe("Zod Mini schemas at arc's schema entry points", () => {
  it("routeInput parses a Mini body and types the output", async () => {
    const { preHandler } = routeInput({ body: Body });
    const request = { body: { name: "tile" } } as FastifyRequest;
    await preHandler[0]?.call({} as never, request, {} as FastifyReply);
    const body = parsed(Body, request.body);
    expectTypeOf(body).toEqualTypeOf<{ name: string; qty: number }>();
    expect(body).toEqual({ name: "tile", qty: 1 });
  });

  it("converts a Mini schema to the request JSON Schema", () => {
    expect(toJsonSchema(Body, "draft-7", "throw", "input")).toMatchObject({
      type: "object",
      required: ["name"],
    });
  });

  it("defineAction types `data` from a Mini schema", () => {
    const action = defineAction({
      schema: zm.object({ reason: zm.string() }),
      permissions: allowPublic(),
      handler: async (_id, data) => {
        expectTypeOf(data.reason).toEqualTypeOf<string>();
        return data;
      },
    });
    expect(action.schema).toBeDefined();
  });

  it("defineTool and definePrompt take Mini shapes", async () => {
    const server = await createMcpServer({
      name: "mini",
      tools: [
        defineTool("add", {
          description: "Add",
          input: { a: zm.number(), b: zm.number() },
          handler: async ({ a, b }) => {
            expectTypeOf(a).toEqualTypeOf<number>();
            return { content: [{ type: "text", text: String(a + b) }] };
          },
        }),
      ],
      prompts: [
        definePrompt("greet", {
          description: "Greet",
          args: { who: zm.string() },
          handler: ({ who }) => ({
            messages: [{ role: "user", content: { type: "text", text: `hi ${who}` } }],
          }),
        }),
      ],
    });
    const { client, close } = await connectMcpTestClient(server);
    closers.push(close);
    const result = await client.callTool({ name: "add", arguments: { a: 2, b: 3 } });
    expect(result.content).toEqual([{ type: "text", text: "5" }]);
    const refused = await client.callTool({ name: "add", arguments: { a: "2", b: 3 } });
    expect(refused.isError).toBe(true);
  });
});
