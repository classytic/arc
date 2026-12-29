/**
 * A create / update tool takes the body HTTP takes: the adapter's generated schema with
 * `fieldRules` layered on it. A rule narrows or annotates a field; it never replaces the schema,
 * so list item types survive and a rule on one field (the tenant rule arc injects) leaves the
 * others in place.
 */

import { describe, expect, it } from "vitest";
import { z } from "zod";
import { defineResource } from "../../../src/core/defineResource.js";
import { fieldRulesToZod } from "../../../src/integrations/mcp/fieldRulesToZod.js";
import { resourceToTools } from "../../../src/integrations/mcp/resourceToTools.js";
import { allowPublic } from "../../../src/permissions/index.js";

const properties = {
  name: { type: "string" },
  tags: { type: "array", items: { type: "string" } },
  lines: {
    type: "array",
    items: {
      type: "object",
      required: ["sku"],
      properties: { sku: { type: "string" }, qty: { type: "integer", minimum: 1 } },
    },
  },
  stock: { type: "integer" },
  address: { type: "object", properties: { city: { type: "string" } } },
  meta: {},
  organizationId: { type: "string" },
};

const permissions = {
  list: allowPublic(),
  get: allowPublic(),
  create: allowPublic(),
  update: allowPublic(),
  delete: allowPublic(),
};

type Schema = {
  type?: string;
  items?: Schema;
  properties?: Record<string, Schema>;
  required?: string[];
  [key: string]: unknown;
};

function toolSchemas(
  extra: Record<string, unknown>,
  bodies: Record<string, unknown> = {
    createBody: { type: "object", required: ["name", "organizationId"], properties },
    updateBody: { type: "object", properties },
  },
): Record<"list" | "create" | "update", Schema> {
  const resource = defineResource({
    name: "order",
    adapter: {
      type: "custom",
      name: "orders",
      repository: {
        getAll: async () => ({ data: [] }),
        getById: async () => null,
        create: async (d: unknown) => d,
        update: async (_id: string, d: unknown) => d,
        delete: async () => ({}),
      },
      generateSchemas: () => bodies,
    },
    permissions,
    ...extra,
  } as never);
  const tools = resourceToTools(resource, {
    names: { list: "list", create: "create", update: "update" },
  });
  const schemaOf = (name: string) => {
    const input = tools.find((t) => t.name === name)?.inputSchema;
    const object = input instanceof z.ZodType ? input : z.object(input as z.ZodRawShape);
    return z.toJSONSchema(object, { io: "input" }) as Schema;
  };
  return { list: schemaOf("list"), create: schemaOf("create"), update: schemaOf("update") };
}

const cases: Array<[string, Record<string, unknown>]> = [
  ["no fieldRules", { tenantField: false }],
  ["the injected tenant rule", { tenantField: "organizationId" }],
  ["the multiTenant preset", { presets: ["multiTenant"] }],
  ["the audited preset", { tenantField: false, presets: ["audited"] }],
  [
    "a rule on another field",
    { tenantField: false, schemaOptions: { fieldRules: { stock: { min: 2 } } } },
  ],
  [
    "an untyped rule on the list field",
    { tenantField: false, schemaOptions: { fieldRules: { tags: { description: "Labels" } } } },
  ],
];

describe.each(cases)("create / update tool body with %s", (_label, extra) => {
  it.each(["create", "update"] as const)("%s keeps every field and its type", (op) => {
    const props = toolSchemas(extra)[op].properties ?? {};
    expect(props.tags).toMatchObject({ type: "array", items: { type: "string" } });
    expect(props.lines?.items).toMatchObject({
      type: "object",
      required: ["sku"],
      properties: { sku: { type: "string" }, qty: { type: "integer", minimum: 1 } },
    });
    expect(props.stock?.type).toBe("integer");
    expect(props.address?.properties?.city).toEqual({ type: "string" });
    expect(props.name).toEqual({ type: "string" });
  });
});

describe("fieldRules over the adapter body", () => {
  it("a rule's constraints reach the field; on a list they constrain each element", () => {
    const { create } = toolSchemas({
      tenantField: false,
      schemaOptions: {
        fieldRules: {
          tags: { description: "Labels", enum: ["new", "sale"] },
          stock: { min: 2, default: 5 },
          meta: { type: "string" },
        },
      },
    });
    expect(create.properties?.tags).toMatchObject({
      type: "array",
      description: "Labels",
      items: { type: "string", enum: ["new", "sale"] },
    });
    expect(create.properties?.stock).toMatchObject({ type: "integer", minimum: 2, default: 5 });
    expect(create.properties?.meta).toEqual({ type: "string" });
  });

  it("`optional` and `required` decide what create demands; update demands only the id", () => {
    const { create, update } = toolSchemas({
      tenantField: false,
      schemaOptions: { fieldRules: { name: { optional: true }, stock: { required: true } } },
    });
    expect(create.required).toEqual(expect.arrayContaining(["stock", "organizationId"]));
    expect(create.required).not.toContain("name");
    expect(update.required).toEqual(["id"]);
  });

  it("a field the server strips or hides is never offered", () => {
    const { create, update } = toolSchemas({
      tenantField: "organizationId",
      schemaOptions: {
        hiddenFields: ["address"],
        readonlyFields: ["meta"],
        fieldRules: { stock: { immutableAfterCreate: true }, lines: { hidden: true } },
      },
    });
    expect(Object.keys(create.properties ?? {}).sort()).toEqual(["name", "stock", "tags"]);
    expect(create.required).toEqual(["name"]);
    expect(Object.keys(update.properties ?? {}).sort()).toEqual(["id", "name", "tags"]);
  });

  it("a typed rule for a field the adapter does not generate still adds it", () => {
    const { create } = toolSchemas({
      tenantField: false,
      schemaOptions: { fieldRules: { coupon: { type: "string", required: true } } },
    });
    expect(create.properties?.coupon).toEqual({ type: "string" });
    expect(create.required).toContain("coupon");
  });

  it("never mutates the schema the adapter returned", () => {
    const createBody = { type: "object", properties: structuredClone(properties) };
    const before = structuredClone(createBody);
    toolSchemas(
      { tenantField: false, schemaOptions: { fieldRules: { tags: { enum: ["new"] } } } },
      { createBody, updateBody: createBody },
    );
    expect(createBody).toEqual(before);
  });

  it("an adapter with one body schema serves both tools", () => {
    const { update } = toolSchemas(
      { tenantField: false },
      { createBody: { type: "object", required: ["name"], properties } },
    );
    expect(update.properties?.tags?.items).toEqual({ type: "string" });
    expect(update.required).toEqual(["id"]);
  });

  it("the list tool keeps the adapter's filter types beside a rule on another field", () => {
    const { list } = toolSchemas({
      tenantField: "organizationId",
      schemaOptions: { filterableFields: ["name", "stock", "organizationId"] },
    });
    expect(list.properties?.name).toEqual({ type: "string" });
    expect(list.properties?.stock?.type).toBe("number");
    expect(list.properties?.organizationId).toBeUndefined();
  });
});

describe("fieldRulesToZod array rules (no adapter schema)", () => {
  const propsOf = (rules: Parameters<typeof fieldRulesToZod>[0]) =>
    (z.toJSONSchema(z.object(fieldRulesToZod(rules)), { io: "input" }) as Schema).properties;

  it("keeps the declared `items`", () => {
    expect(propsOf({ tags: { type: "array", items: { type: "string" } } })?.tags).toEqual({
      type: "array",
      items: { type: "string" },
    });
  });

  it("an `enum` on an array rule constrains each element, not the list", () => {
    expect(propsOf({ tags: { type: "array", enum: ["new", "sale"] } })?.tags).toEqual({
      type: "array",
      items: { type: "string", enum: ["new", "sale"] },
    });
  });

  it("without `items` any element is accepted", () => {
    expect(propsOf({ tags: { type: "array" } })?.tags).toEqual({ type: "array", items: {} });
  });
});
