/**
 * A tool's input schema keeps what its source schema says: `integer`, `minimum`/`maximum`
 * (`min`/`max` in fieldRules), `default` (advertised and applied), no invented description, and an
 * invalid `pattern` refuses the tool at build time.
 */

import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import type { ResourceDefinition } from "../../../src/core/defineResource.js";
import { createMcpServer } from "../../../src/integrations/mcp/createMcpServer.js";
import { fieldRulesToZod } from "../../../src/integrations/mcp/fieldRulesToZod.js";
import { jsonSchemaToZodShape } from "../../../src/integrations/mcp/jsonSchemaToZod.js";
import { resourceToTools } from "../../../src/integrations/mcp/resourceToTools.js";
import {
  type ConnectedMcpTestClient,
  connectMcpTestClient,
} from "../../../src/integrations/mcp/testing.js";
import { allowPublic } from "../../../src/permissions/index.js";

const QUOTA = {
  type: "object",
  required: ["name"],
  properties: {
    name: { type: "string", pattern: "^[a-z]+$" },
    quotaMB: { type: "integer", minimum: 128, maximum: 10240, default: 512 },
    tier: { type: "string", enum: ["shared"], default: "shared" },
    note: { type: "string", description: "Free text" },
  },
} as const;

type Prop = {
  type?: string;
  minimum?: number;
  maximum?: number;
  default?: unknown;
  description?: string;
  pattern?: string;
};
const advertised = (shape: Record<string, z.ZodType>) =>
  (z.toJSONSchema(z.object(shape), { io: "input" }) as { properties: Record<string, Prop> })
    .properties;

function provisionResource(schema: Record<string, unknown> = QUOTA): ResourceDefinition {
  return {
    name: "database",
    displayName: "Database",
    tag: "Database",
    prefix: "/databases",
    permissions: {},
    routes: [],
    middlewares: {},
    disabledRoutes: ["list", "get", "create", "update", "delete"],
    actions: {
      provision: {
        id: false,
        permissions: allowPublic(),
        schema,
        handler: async (_id: string, data: Record<string, unknown>) => data,
      },
    },
    _appliedPresets: [],
    _pendingHooks: [],
  } as unknown as ResourceDefinition;
}

let connected: ConnectedMcpTestClient | undefined;
afterEach(async () => {
  await connected?.close();
  connected = undefined;
});

describe("action tool input (schema IR path)", () => {
  it("advertises integer, minimum, maximum and default; no description where none was written", () => {
    const [tool] = resourceToTools(provisionResource());
    const props = advertised(tool?.inputSchema as Record<string, z.ZodType>);
    expect(props.quotaMB).toMatchObject({
      type: "integer",
      minimum: 128,
      maximum: 10240,
      default: 512,
    });
    expect(props.tier).toMatchObject({ default: "shared" });
    expect(props.name?.pattern).toBe("^[a-z]+$");
    expect(props.quotaMB?.description).toBeUndefined();
    expect(props.name?.description).toBeUndefined();
    expect(props.note?.description).toBe("Free text");
  });

  it("over the wire: a default is applied, a fraction and an out-of-range number are refused", async () => {
    connected = await connectMcpTestClient(() =>
      createMcpServer(
        { name: "fidelity", tools: resourceToTools(provisionResource()) },
        { current: null },
      ),
    );
    const { client } = connected;
    const ok = await client.callTool({ name: "database_provision", arguments: { name: "app" } });
    expect(ok.isError).toBeFalsy();
    expect(ok.structuredContent).toEqual({ name: "app", quotaMB: 512, tier: "shared" });
    for (const quotaMB of [512.5, 64, 20000]) {
      const refused = await client.callTool({
        name: "database_provision",
        arguments: { name: "app", quotaMB },
      });
      expect(refused.isError, `quotaMB ${quotaMB}`).toBe(true);
    }
  });

  it("an invalid pattern refuses the tool at build time, naming the field", () => {
    const bad = { type: "object", properties: { name: { type: "string", pattern: "([a-z" } } };
    expect(() => resourceToTools(provisionResource(bad))).toThrow(/name.*pattern/);
  });

  it("a oneOf / anyOf keeps every branch: an array of a discriminated union accepts each arm", () => {
    const arm = (kind: string, extra: Record<string, unknown>) => ({
      type: "object",
      additionalProperties: false,
      required: ["kind", ...Object.keys(extra)],
      properties: { kind: { type: "string", const: kind, enum: [kind] }, ...extra },
    });
    const ask = arm("ask", { question: { type: "string" } });
    const code = arm("code", { legs: { type: "array", items: { type: "object" } } });
    for (const key of ["oneOf", "anyOf"]) {
      const schema = {
        type: "object",
        properties: { proposals: { type: "array", items: { [key]: [ask, code] } } },
      };
      const [tool] = resourceToTools(provisionResource(schema));
      const input = z.object(tool?.inputSchema as Record<string, z.ZodType>);
      const both = {
        proposals: [
          { kind: "ask", question: "which?" },
          { kind: "code", legs: [{}] },
        ],
      };
      expect(input.safeParse(both).success, key).toBe(true);
      expect(input.safeParse({ proposals: [{ kind: "ask", legs: [] }] }).success, key).toBe(false);
    }
  });
});

describe("jsonSchemaToZodShape (adapter body path)", () => {
  it("create: integer, bounds and default; update: bounds without the default", () => {
    const create = advertised(jsonSchemaToZodShape(QUOTA as never, "create") ?? {});
    expect(create.quotaMB).toMatchObject({
      type: "integer",
      minimum: 128,
      maximum: 10240,
      default: 512,
    });
    expect(create.quotaMB?.description).toBeUndefined();
    const update = advertised(jsonSchemaToZodShape(QUOTA as never, "update") ?? {});
    expect(update.quotaMB).toMatchObject({ type: "integer", minimum: 128, maximum: 10240 });
    expect(update.quotaMB?.default).toBeUndefined();
  });

  it("an invalid pattern throws, naming the field", () => {
    const bad = { type: "object", properties: { code: { type: "string", pattern: "(" } } };
    expect(() => jsonSchemaToZodShape(bad as never)).toThrow(/code.*pattern/);
  });
});

describe("fieldRulesToZod (fieldRules path)", () => {
  const rules = {
    quotaMB: { type: "integer", min: 128, max: 10240, default: 512 },
    budget: { type: "number", min: 0 },
    name: { type: "string", pattern: "^[a-z]+$" },
  };

  it("create: integer, min/max and default; update: no default", () => {
    const create = advertised(fieldRulesToZod(rules, { mode: "create" }));
    expect(create.quotaMB).toMatchObject({
      type: "integer",
      minimum: 128,
      maximum: 10240,
      default: 512,
    });
    expect(create.budget).toMatchObject({ type: "number", minimum: 0 });
    const update = advertised(fieldRulesToZod(rules, { mode: "update" }));
    expect(update.quotaMB).toMatchObject({ type: "integer", minimum: 128, maximum: 10240 });
    expect(update.quotaMB?.default).toBeUndefined();
  });

  it("an invalid pattern throws, naming the field", () => {
    expect(() => fieldRulesToZod({ code: { type: "string", pattern: "[" } })).toThrow(
      /code.*pattern/,
    );
  });
});
