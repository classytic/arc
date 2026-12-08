/**
 * Tool names read `<resource>_<operation>`; `mcp.name` on an action, route or aggregation names
 * that tool outright; `mcp: { name }` on the resource renames its segment; a name outside the MCP
 * charset refuses the build.
 */

import { describe, expect, it } from "vitest";
import { defineResource } from "../../../src/core/defineResource.js";
import { resourceToTools } from "../../../src/integrations/mcp/resourceToTools.js";
import { allowPublic } from "../../../src/permissions/index.js";
import { anAdapter } from "../../_harness/index.js";

type Config = Parameters<typeof defineResource>[0];

function database(extra: Partial<Config> = {}) {
  return defineResource({
    name: "database",
    adapter: anAdapter([]),
    tenantField: false,
    crud: { list: true, get: true },
    permissions: { list: allowPublic(), get: allowPublic() },
    routes: [
      {
        method: "GET",
        path: "/usage",
        operation: "usage",
        permissions: allowPublic(),
        handler: async () => ({ data: {} }),
      },
    ],
    actions: {
      rotate_password: { permissions: allowPublic(), handler: async () => ({}) },
      quote: {
        id: false,
        permissions: allowPublic(),
        handler: async () => ({}),
        mcp: { name: "price_a_database" },
      },
    },
    ...extra,
  } as Config);
}

const names = (r: ReturnType<typeof database>, config?: Parameters<typeof resourceToTools>[1]) =>
  resourceToTools(r, config)
    .map((t) => t.name)
    .sort();

describe("MCP tool names", () => {
  it("default: <resource>_<operation> for CRUD, routes and actions; mcp.name names its tool", () => {
    expect(names(database())).toEqual(
      [
        "database_get",
        "database_list",
        "database_rotate_password",
        "database_usage",
        "price_a_database",
      ].sort(),
    );
  });

  it("a resource-level mcp.name renames the segment; the prefix goes in front", () => {
    expect(
      names(database({ mcp: { name: "db" } } as Partial<Config>), { toolNamePrefix: "h6" }),
    ).toEqual(
      [
        "h6_db_get",
        "h6_db_list",
        "h6_db_rotate_password",
        "h6_db_usage",
        "price_a_database",
      ].sort(),
    );
  });

  it("a name outside the MCP charset refuses the build", () => {
    const bad = database({
      actions: {
        quote: {
          id: false,
          permissions: allowPublic(),
          handler: async () => ({}),
          mcp: { name: "price a db" },
        },
      },
    } as Partial<Config>);
    expect(() => resourceToTools(bad)).toThrow(/not a valid MCP tool name/);
  });

  it("a misspelt key inside an mcp object refuses defineResource, naming the nearest", () => {
    expect(() => database({ mcp: { nmae: "db" } } as unknown as Partial<Config>)).toThrow(
      /mcp: unknown key `nmae`[\s\S]*did you mean `name`/,
    );
    expect(() =>
      database({
        actions: {
          quote: {
            id: false,
            permissions: allowPublic(),
            handler: async () => ({}),
            mcp: { tilte: "Quote" },
          },
        },
      } as unknown as Partial<Config>),
    ).toThrow(/actions\.quote mcp: unknown key `tilte`[\s\S]*did you mean `title`/);
  });
});
