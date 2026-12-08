/**
 * A Zod schema registered with `.meta({ id })` is ONE `components.schemas` entry, referenced
 * by `$ref` from every operation that uses it; no operation carries its own `definitions`.
 */

import { describe, expect, it } from "vitest";
import { z } from "zod";
import { buildOpenApiSpec } from "../../src/docs/openapi.js";
import type { RegistryEntry } from "../../src/types/index.js";
import { convertOpenApiSchemas } from "../../src/utils/schemaConverter.js";
import { describedStub } from "../_helpers/described-stub.js";

const Address = z
  .object({ city: z.string(), zip: z.string().default("1000") })
  .meta({ id: "DocsAddress", description: "A postal address", examples: [{ city: "Dhaka" }] });

const Money = z.object({ amount: z.number(), currency: z.string() }).meta({ id: "DocsMoney" });

function entry(overrides: Partial<RegistryEntry>): RegistryEntry {
  return {
    name: "shipment",
    displayName: "Shipment",
    tag: "Shipments",
    prefix: "/shipments",
    presets: [],
    described: describedStub("shipment", "/shipments"),
    plugin: null,
    ...overrides,
  };
}

function spec() {
  return buildOpenApiSpec([
    entry({
      customRoutes: [
        {
          method: "POST",
          path: "/quote",
          handler: "quote",
          schema: {
            body: z.object({ from: Address, to: Address.optional(), declared: Money }),
            response: { 200: z.object({ origin: Address, price: Money }) },
          },
        },
      ],
      actions: [{ name: "redirect", schema: z.object({ to: Address }) }],
      openApiSchemas: convertOpenApiSchemas({
        createBody: z.object({ origin: Address, value: Money }),
      }),
    }),
  ]);
}

const PATH_REFS = /#\/(definitions|\$defs)\//;

describe("OpenAPI — Zod metadata ids become shared components", () => {
  it("emits one component per id and no operation-local definitions", () => {
    const doc = spec();
    const text = JSON.stringify(doc);
    expect(text).not.toMatch(PATH_REFS);
    expect(text).not.toContain('"definitions"');
    expect(text).not.toContain('"$defs"');
    expect(doc.components.schemas.DocsMoney).toMatchObject({
      type: "object",
      required: ["amount", "currency"],
    });
  });

  it("references the component from request bodies, responses and resource inputs", () => {
    const doc = spec();
    const quote = doc.paths["/shipments/quote"]?.post;
    const body = quote?.requestBody?.content["application/json"]?.schema as {
      properties: Record<string, unknown>;
    };
    expect(body.properties.declared).toEqual({ $ref: "#/components/schemas/DocsMoneyInput" });
    const ok = quote?.responses["200"]?.content?.["application/json"]?.schema as {
      properties: Record<string, unknown>;
    };
    expect(ok.properties.price).toEqual({ $ref: "#/components/schemas/DocsMoney" });
    const input = doc.components.schemas.shipmentInput as { properties: Record<string, unknown> };
    expect(input.properties.value).toEqual({ $ref: "#/components/schemas/DocsMoneyInput" });
  });

  it("names the request shape <id>Input when it differs from the response shape", () => {
    const doc = spec();
    // `.default()` makes `zip` optional on input and present on output; a non-strict object
    // strips unknown keys on input and declares `additionalProperties: false` on output.
    expect(doc.components.schemas.DocsAddress).toMatchObject({
      required: ["city", "zip"],
      additionalProperties: false,
    });
    expect(doc.components.schemas.DocsAddressInput).toMatchObject({ required: ["city"] });
    expect(doc.components.schemas.DocsAddressInput).not.toHaveProperty("additionalProperties");
    const quote = doc.paths["/shipments/quote"]?.post;
    const body = quote?.requestBody?.content["application/json"]?.schema as {
      properties: Record<string, unknown>;
    };
    expect(body.properties.from).toEqual({ $ref: "#/components/schemas/DocsAddressInput" });
    const ok = quote?.responses["200"]?.content?.["application/json"]?.schema as {
      properties: Record<string, unknown>;
    };
    expect(ok.properties.origin).toEqual({ $ref: "#/components/schemas/DocsAddress" });
  });

  it("hoists an action body's ids to components", () => {
    const doc = spec();
    const action = doc.paths["/shipments/{id}/action"]?.post;
    const text = JSON.stringify(action);
    expect(text).toContain('"$ref":"#/components/schemas/DocsAddress');
  });

  it("writes metadata `examples` as the OpenAPI 3.0 `example`", () => {
    const doc = spec();
    const address = doc.components.schemas.DocsAddress as Record<string, unknown>;
    expect(address.description).toBe("A postal address");
    expect(address.example).toEqual({ city: "Dhaka" });
    expect(address).not.toHaveProperty("examples");
  });
});
