/**
 * A `fieldRules` key naming a nested path with a write or schema rule is refused by
 * `defineResource()`, whether it sits on the resource's `schemaOptions` or inside the adapter's own
 * schema options. It is never downgraded to the schema-generation warning: that path boots the
 * resource without its body schema.
 */

import { buildCrudSchemasFromModel } from "@classytic/mongokit";
import { createMongooseAdapter } from "@classytic/mongokit/adapter";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { defineResource } from "../../src/core/defineResource.js";
import { allowPublic } from "../../src/permissions/index.js";
import {
  createMockModel,
  createMockRepository,
  setupTestDatabase,
  teardownTestDatabase,
} from "../setup.js";

beforeAll(async () => {
  await setupTestDatabase();
});

afterAll(async () => {
  await teardownTestDatabase();
});

const permissions = {
  list: allowPublic(),
  get: allowPublic(),
  create: allowPublic(),
  update: allowPublic(),
  delete: allowPublic(),
};

function define(name: string, opts: { resourceRules?: object; adapterRules?: object }) {
  const Model = createMockModel(`FieldRuleNested_${name}`);
  return defineResource({
    name: `nested-${name}`,
    prefix: `/nested-${name}`,
    adapter: createMongooseAdapter({
      model: Model,
      repository: createMockRepository(Model) as never,
      ...(opts.adapterRules
        ? {
            schemaGenerator: (m: never, o: object) =>
              buildCrudSchemasFromModel(m, {
                ...(o as object),
                fieldRules: opts.adapterRules,
              } as never),
          }
        : {}),
    }),
    permissions,
    ...(opts.resourceRules ? { schemaOptions: { fieldRules: opts.resourceRules } as never } : {}),
  });
}

describe("defineResource — nested-path field rules", () => {
  it("refuses one on schemaOptions, naming the resource and the key", () => {
    let caught: (Error & { code?: string }) | undefined;
    try {
      define("resource", { resourceRules: { "items.status": { systemManaged: true } } });
    } catch (err) {
      caught = err as Error & { code?: string };
    }
    expect(caught?.message).toMatch(
      /\[Arc\] Resource 'nested-resource': fieldRules\['items\.status'\]/,
    );
    expect(caught?.code).toBe("repo_core.field_rule.nested_path");
  });

  it("refuses one inside the adapter's schema options instead of booting without a schema", () => {
    expect(() =>
      define("adapter", { adapterRules: { "variants.priceMode": { nullable: true } } }),
    ).toThrow(/fieldRules\['variants\.priceMode'\]/);
  });

  it("accepts read-side flags on a nested path and top-level write rules", () => {
    expect(() =>
      define("ok", {
        resourceRules: { "secret.token": { hidden: true }, name: { systemManaged: true } },
      }),
    ).not.toThrow();
  });
});
