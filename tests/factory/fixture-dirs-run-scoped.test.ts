/**
 * A test never writes a fixed fixture folder: every one comes from `runScopedDir`
 * (`tests/_support/fixture-dir.ts`), so two vitest runs on one checkout cannot collide.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

const TESTS = join(import.meta.dirname, "..");

/** A literal folder next to the test, under `tmpdir()`, or under `node_modules/.cache`. */
const FIXED_DIR = [
  /(?:join|resolve)\(\s*import\.meta\.dirname\s*,\s*["'`]__/,
  /(?:join|resolve)\(\s*(?:os\.)?tmpdir\(\)\s*,\s*["'][^"']+["']\s*\)/,
  /["']\.cache["']\s*,\s*["'][^"']+["']\s*\)/,
];

function offending(line: string): boolean {
  // `mkdtemp` gives a unique folder from a fixed prefix.
  return !/mkdtemp/.test(line) && FIXED_DIR.some((re) => re.test(line));
}

function testFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name.startsWith("__")) continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) testFiles(path, out);
    else if (/\.(?:m?ts|m?js)$/.test(entry.name)) out.push(path);
  }
  return out;
}

describe("fixture folders are scoped to the run", () => {
  it("the scan catches each fixed form and passes the scoped ones", () => {
    expect(offending(`const D = join(import.meta.dirname, "__fixtures_x__");`)).toBe(true);
    expect(offending(`const D = path.join(tmpdir(), "arc-fixed");`)).toBe(true);
    expect(offending(`const D = path.join(ROOT, "node_modules", ".cache", "arc-x");`)).toBe(true);
    expect(offending(`const D = runScopedDir(import.meta.dirname, "__fixtures_x__");`)).toBe(false);
    expect(offending(`const D = mkdtempSync(join(tmpdir(), "arc-x-"));`)).toBe(false);
  });

  it("no test writes a fixed folder", () => {
    const files = testFiles(TESTS).filter((f) => !f.endsWith("fixture-dirs-run-scoped.test.ts"));
    // Floor: a broken walk that finds nothing must not pass.
    expect(files.length).toBeGreaterThan(500);
    const found: string[] = [];
    for (const file of files) {
      readFileSync(file, "utf8")
        .split("\n")
        .forEach((line, i) => {
          if (offending(line)) found.push(`${relative(TESTS, file)}:${i + 1}: ${line.trim()}`);
        });
    }
    expect(found, "use runScopedDir from tests/_support/fixture-dir.ts").toEqual([]);
  });
});
