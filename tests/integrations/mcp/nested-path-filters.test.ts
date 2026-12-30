/**
 * A filter declared on a nested path (`variant.of`, `lines.sku`) is an input of the list tool,
 * typed from the adapter's schema, and reaches the repository as REST sends it. The strict list
 * input refuses a key it does not name, so a dropped path was a filter no agent could use.
 */

import { describe, expect, it } from "vitest";
import { z } from "zod";
import { defineResource } from "../../../src/core/defineResource.js";
import { resourceToTools } from "../../../src/integrations/mcp/resourceToTools.js";
import { allowPublic } from "../../../src/permissions/index.js";

const properties = {
  name: { type: "string" },
  variant: {
    type: "object",
    properties: {
      of: { type: "string", description: "The ad this one is a version of" },
      size: { type: "string", enum: ["small", "large"] },
      spend: { type: "number" },
      deep: { type: "object", properties: { code: { type: "string" } } },
    },
  },
  lines: {
    type: "array",
    items: { type: "object", properties: { sku: { type: "string" }, qty: { type: "integer" } } },
  },
};

function listTool(schemaOptions: Record<string, unknown>, config: Record<string, unknown> = {}) {
  const seen: Record<string, unknown>[] = [];
  const resource = defineResource({
    name: "ad",
    tenantField: false,
    adapter: {
      type: "custom",
      name: "ads",
      repository: {
        getAll: async (options: Record<string, unknown>) => {
          seen.push(options);
          return { data: [] };
        },
        getById: async () => null,
        create: async (d: unknown) => d,
        update: async (_id: string, d: unknown) => d,
        delete: async () => ({}),
      },
      generateSchemas: () => ({
        createBody: { type: "object", properties },
        updateBody: { type: "object", properties },
      }),
    },
    permissions: { list: allowPublic() },
    schemaOptions,
  } as never);
  const tool = resourceToTools(resource, { operations: ["list"], ...config })[0];
  if (!tool) throw new Error("no list tool");
  const input = tool.inputSchema as z.ZodObject;
  const json = z.toJSONSchema(input, { io: "input" }) as {
    properties: Record<string, Record<string, unknown>>;
  };
  return { tool, input, fields: json.properties, seen };
}

describe("MCP list tool — filters on nested paths", () => {
  it("offers a declared nested path with the type the adapter gives it", () => {
    const { fields } = listTool({
      filterableFields: [
        "name",
        "variant.of",
        "variant.size",
        "variant.spend",
        "variant.deep.code",
      ],
    });
    expect(fields["variant.of"]).toMatchObject({
      type: "string",
      description: "The ad this one is a version of",
    });
    expect(fields["variant.size"]).toMatchObject({ enum: ["small", "large"] });
    expect(fields["variant.spend"]).toMatchObject({ type: "number" });
    expect(fields["variant.deep.code"]).toMatchObject({ type: "string" });
  });

  it("looks through a list into its items", () => {
    const { fields } = listTool({ filterableFields: ["lines.sku", "lines.qty"] });
    expect(fields["lines.sku"]).toMatchObject({ type: "string" });
    expect(fields["lines.qty"]).toMatchObject({ type: "number" });
  });

  it("still refuses a nested path nobody declared, or that the schema does not have", () => {
    const { input, fields } = listTool({ filterableFields: ["variant.of", "variant.nope"] });
    expect(input.safeParse({ "variant.of": "a1" }).success).toBe(true);
    expect(input.safeParse({ "variant.size": "small" }).success).toBe(false);
    expect(fields["variant.nope"]).toBeUndefined();
  });

  it.each([
    ["a hidden parent", { fieldRules: { variant: { hidden: true } } }, {}],
    ["a hidden path", { fieldRules: { "variant.of": { hidden: true } } }, {}],
    ["a system-managed parent", { fieldRules: { variant: { systemManaged: true } } }, {}],
    ["hiddenFields", { hiddenFields: ["variant"] }, {}],
    ["the MCP hideFields override", {}, { hideFields: ["variant"] }],
  ])("does not offer a path under %s", (_label, options, config) => {
    const { fields } = listTool({ filterableFields: ["name", "variant.of"], ...options }, config);
    expect(fields.name).toBeDefined();
    expect(fields["variant.of"]).toBeUndefined();
  });

  it("hands the filter to the repository under its dotted name", async () => {
    const { tool, seen } = listTool({ filterableFields: ["variant.of"] });
    const result = await tool.handler({ "variant.of": "a1" }, {} as never);
    expect(result.isError).toBeFalsy();
    expect(seen[0]).toMatchObject({ filters: { "variant.of": "a1" } });
  });
});
