/**
 * The three-layer page cap: the parser, the repository's pagination engine and arc each cap page
 * size and the lowest wins silently, so a parser allowing more than the repository serves a
 * truncated page with a 200. arc holds both and refuses that resource outside production (it logs
 * in production, the same stance as the outbox boot check).
 */

import { afterEach, describe, expect, it } from "vitest";
import { defineResource } from "../../src/core/defineResource.js";
import { allowPublic } from "../../src/permissions/index.js";

/** Structural stand-ins — arc reads these shapes, never imports a kit. */
const parser = (maxLimit?: number) => ({ maxLimit, parse: () => ({}) }) as never;
const adapterWithRepoCap = (maxLimit?: number) =>
  ({
    repository: {
      ...(maxLimit === undefined ? {} : { _pagination: { config: { maxLimit } } }),
      create: async () => ({}),
      getAll: async () => [],
      getOne: async () => null,
      update: async () => null,
      delete: async () => null,
    },
  }) as never;

const diagnosticsOf = (r: ReturnType<typeof defineResource>) =>
  (r as unknown as { _diagnostics?: Array<{ code: string; message: string }> })._diagnostics ?? [];

const build = (parserCap?: number, repoCap?: number) =>
  defineResource({
    name: "account",
    adapter: adapterWithRepoCap(repoCap),
    queryParser: parser(parserCap),
    permissions: { list: allowPublic(), get: allowPublic() },
    crud: { list: true, get: true },
  });

const env = process.env.NODE_ENV;
afterEach(() => {
  process.env.NODE_ENV = env;
});

describe("pagination cap mismatch", () => {
  it("refuses the resource outside production, naming both numbers", () => {
    expect(() => build(1000, 100)).toThrow(
      expect.objectContaining({
        code: "pagination-cap-mismatch",
        message: expect.stringMatching(/allows 1000 rows per page but the repository caps at 100/),
      }),
    );
  });

  it("an unrecognised NODE_ENV refuses too", () => {
    process.env.NODE_ENV = "staging";
    expect(() => build(1000, 100)).toThrow(
      expect.objectContaining({ code: "pagination-cap-mismatch" }),
    );
  });

  it.each(["production", "prod"])("NODE_ENV=%s boots and logs a warning instead", (value) => {
    process.env.NODE_ENV = value;
    const d = diagnosticsOf(build(1000, 100)).find((x) => x.code === "pagination-cap-mismatch") as
      | { severity?: string; message: string }
      | undefined;
    expect(d?.severity).toBe("warn");
    expect(d?.message).toContain("1000");
  });

  it("stays quiet when the repository allows at least as much", () => {
    expect(diagnosticsOf(build(1000, 1000)).map((d) => d.code)).not.toContain(
      "pagination-cap-mismatch",
    );
  });

  it("stays quiet when the parser is the STRICTER of the two", () => {
    expect(diagnosticsOf(build(50, 100)).map((d) => d.code)).not.toContain(
      "pagination-cap-mismatch",
    );
  });

  it("skips a kit that exposes no pagination config, rather than guessing", () => {
    expect(diagnosticsOf(build(1000, undefined)).map((d) => d.code)).not.toContain(
      "pagination-cap-mismatch",
    );
  });

  it("skips a parser that declares no cap", () => {
    expect(diagnosticsOf(build(undefined, 100)).map((d) => d.code)).not.toContain(
      "pagination-cap-mismatch",
    );
  });
});
