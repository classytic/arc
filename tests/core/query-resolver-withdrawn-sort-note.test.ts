/**
 * The framework's `-createdAt` default is withdrawn when `allowedSortFields` exclude it, and lists then
 * send NO sort: the repository applies its own default (mongokit: `-createdAt`, usually unindexed). That
 * read and sorted every matching row on every page (IMS lab S1, 2026-12-12). The resolver says so once,
 * outside production; a declared `defaultSort` or a permitted default says nothing.
 */
import { afterEach, describe, expect, it } from "vitest";
import { QueryResolver } from "../../src/core/QueryResolver.js";
import { configureArcLogger } from "../../src/logger/index.js";

const parser = (allowedSortFields?: string[]) => ({
  allowedSortFields,
  parse: () => ({ filters: {} }) as never,
});

function capture() {
  const warnings: string[] = [];
  configureArcLogger({
    writer: {
      debug: () => undefined,
      info: () => undefined,
      warn: (...args: unknown[]) => warnings.push(args.map(String).join(" ")),
      error: () => undefined,
    },
  });
  return warnings;
}

const listOnce = (r: QueryResolver) => r.resolve({ query: {} } as never, undefined).sort;

describe("QueryResolver: withdrawn default sort", () => {
  afterEach(() => configureArcLogger({}));

  it("sends no sort and notes it once per resource", () => {
    const warnings = capture();
    const r = new QueryResolver({ queryParser: parser(["reportedAt", "priority"]) as never });
    expect(listOnce(r)).toBeUndefined();
    expect(listOnce(r)).toBeUndefined();
    const notes = warnings.filter((w) => w.includes("no defaultSort declared"));
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain("reportedAt, priority");
  });

  it("says nothing when the resource declares defaultSort or the default is permitted", () => {
    const warnings = capture();
    expect(
      listOnce(
        new QueryResolver({
          queryParser: parser(["reportedAt"]) as never,
          defaultSort: "-reportedAt",
        }),
      ),
    ).toBe("-reportedAt");
    expect(listOnce(new QueryResolver({ queryParser: parser(["createdAt"]) as never }))).toBe(
      "-createdAt",
    );
    expect(warnings.filter((w) => w.includes("no defaultSort declared"))).toHaveLength(0);
  });
});
