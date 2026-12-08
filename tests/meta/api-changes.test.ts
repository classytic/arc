import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ARC_DEPRECATIONS, ARC_REMOVALS } from "../../src/meta/apiChanges.js";
import * as meta from "../../src/meta/index.js";

const SRC = new URL("../../src/", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) return sources(full);
    return full.endsWith(".ts") && !full.includes(`${join("src", "meta")}`) ? [full] : [];
  });
}

const text = sources(SRC).map((f) => readFileSync(f, "utf8"));
const literalKeys = new Set(
  text.flatMap((t) => [
    ...[...t.matchAll(/warnDeprecated\(\s*"([^"]+)"/g)].map((m) => m[1] as string),
    ...[...t.matchAll(/deprecatedNamespace\(\s*[\w.]+,\s*"([^"]+)"/g)].map((m) => m[1] as string),
  ]),
);
const referencedIds = new Set(
  text.flatMap((t) => [...t.matchAll(/\bwarn\("([a-z-]+\.[^"]+)"/g)].map((m) => m[1] as string)),
);

describe("ARC_DEPRECATIONS is the one list of deprecated spellings", () => {
  it("scans enough call sites to mean something", () => {
    expect(literalKeys.size + referencedIds.size).toBeGreaterThanOrEqual(10);
  });

  it("every warnDeprecated key in src/ has a row", () => {
    const warnKeys = new Set(ARC_DEPRECATIONS.map((d) => d.warnKey));
    expect([...literalKeys].filter((k) => !warnKeys.has(k))).toEqual([]);
  });

  it("every row is warned somewhere, by its key or its id", () => {
    const unused = ARC_DEPRECATIONS.filter(
      (d) => !literalKeys.has(d.warnKey) && !referencedIds.has(d.id),
    ).map((d) => d.id);
    expect(unused).toEqual([]);
  });

  it("ids are unique across deprecations and removals", () => {
    const ids = [...ARC_DEPRECATIONS, ...ARC_REMOVALS].map((r) => r.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("is exported from the @classytic/arc/meta entry", () => {
    expect(meta.ARC_DEPRECATIONS).toBe(ARC_DEPRECATIONS);
    expect(meta.ARC_REMOVALS).toBe(ARC_REMOVALS);
  });
});

describe("wiki/removed.md", () => {
  it("lists every ARC_REMOVALS key", () => {
    const page = readFileSync(new URL("../../wiki/removed.md", import.meta.url), "utf8");
    const missing = ARC_REMOVALS.filter(
      (r) => !new RegExp(`\\b${r.key.split(".").pop()}\\b`).test(page),
    ).map((r) => r.id);
    expect(missing).toEqual([]);
  });
});
