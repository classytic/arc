import { describe, expect, it } from "vitest";
import { resolveCatalogRanges } from "../../src/cli/commands/init/dependency-plan.js";

const workspace = [
  "# --- fleet-versions: generated ---",
  "catalogMode: strict",
  "catalog:",
  "  zod: 4.6.7",
  "  '@types/node': 26.6.11",
  "catalogs:",
  "  fleet:",
  "    '@classytic/mongokit': 3.50.1",
  "  peer:",
  "    '@classytic/primitives': '>=0.41.0'",
  "    fastify: '>=5.12.8'",
  "overrides:",
  "  fastify: 5.12.8",
  "",
].join("\n");

describe("resolveCatalogRanges", () => {
  it("resolves the default and named catalogs", () => {
    expect(
      resolveCatalogRanges(
        {
          zod: "catalog:",
          "@classytic/primitives": "catalog:peer",
          fastify: "catalog:peer",
          "@classytic/mongokit": "catalog:fleet",
        },
        "pnpm-workspace.yaml",
        workspace,
      ),
    ).toEqual({
      zod: "4.6.7",
      "@classytic/primitives": ">=0.41.0",
      fastify: ">=5.12.8",
      "@classytic/mongokit": "3.50.1",
    });
  });

  it("passes a published range through untouched", () => {
    expect(resolveCatalogRanges({ fastify: ">=5.12.8" }, "missing.yaml", undefined)).toEqual({
      fastify: ">=5.12.8",
    });
  });

  it("refuses a catalog entry it cannot resolve instead of dropping it", () => {
    expect(() =>
      resolveCatalogRanges({ mongoose: "catalog:peer" }, "pnpm-workspace.yaml", workspace),
    ).toThrow(/no peer catalog entry/);
    expect(() => resolveCatalogRanges({ zod: "catalog:peer" }, "missing.yaml", undefined)).toThrow(
      /no peer catalog entry/,
    );
  });

  it("does not read a top-level section after the catalogs as a catalog", () => {
    expect(() =>
      resolveCatalogRanges({ fastify: "catalog:overrides" }, "pnpm-workspace.yaml", workspace),
    ).toThrow();
  });
});
