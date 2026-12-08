/**
 * A test-built app never inherits production load-shedding. Vitest reuses a worker process across
 * files, so its RSS, heap and event loop carry every earlier file's work; the production preset's
 * `underPressure` (1 GiB RSS / heap, ELU 0.98, 3 s delay) then answers 503 mid-file on whatever
 * runs late. Every `createApp({ ... })` in a test states a `preset` or an `underPressure`.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

const TESTS = join(import.meta.dirname, "..");

/** `code` with comment bodies and string-literal bodies blanked, so prose naming `createApp({` is not a call. */
function codeOnly(code: string): string {
  let out = "";
  let i = 0;
  while (i < code.length) {
    const c = code[i];
    const next = code[i + 1];
    if (c === "/" && next === "/") {
      const end = code.indexOf("\n", i);
      i = end === -1 ? code.length : end;
    } else if (c === "/" && next === "*") {
      const end = code.indexOf("*/", i + 2);
      i = end === -1 ? code.length : end + 2;
    } else if (c === '"' || c === "'" || c === "`") {
      let j = i + 1;
      while (j < code.length && code[j] !== c) j += code[j] === "\\" ? 2 : 1;
      out += `${c}${c}`;
      i = j + 1;
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

/** `createApp({ ... })` calls in `code` that name neither `preset` nor `underPressure`. */
export function unshieldedApps(source: string): number {
  const code = codeOnly(source);
  let count = 0;
  for (const m of code.matchAll(/createApp\(\s*\{/g)) {
    const open = (m.index ?? 0) + m[0].length - 1;
    let depth = 0;
    let end = open;
    for (; end < code.length; end++) {
      if (code[end] === "{") depth++;
      else if (code[end] === "}" && --depth === 0) break;
    }
    const literal = code.slice(open, end);
    if (!/\bpreset\s*:/.test(literal) && !/\bunderPressure\s*:/.test(literal)) count++;
  }
  return count;
}

function testFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = join(dir, e.name);
    if (e.isDirectory())
      return e.name === "node_modules" || e.name.startsWith("__") ? [] : testFiles(full);
    return e.name.endsWith(".test.ts") && full !== import.meta.filename ? [full] : [];
  });
}

describe("test apps do not shed load", () => {
  it("the scan tells a shielded app from an unshielded one", () => {
    expect(unshieldedApps("await createApp({ resources: [r], logger: false });")).toBe(1);
    expect(unshieldedApps('await createApp({ preset: "testing", resources: [r] });')).toBe(0);
    expect(
      unshieldedApps("await createApp({ underPressure: false, auth: { mode: 'none' } });"),
    ).toBe(0);
  });

  it("the scan ignores createApp named in a string or a comment", () => {
    expect(unshieldedApps('const fix = "supply createApp({ ports: { outbox } })";')).toBe(0);
    expect(unshieldedApps("// call createApp({ resources }) first\n/* createApp({ x }) */")).toBe(
      0,
    );
    expect(
      unshieldedApps(
        'it("createApp({ a })", async () => { await createApp({ logger: false }); });',
      ),
    ).toBe(1);
  });

  it("every createApp in tests/ states a preset or underPressure", () => {
    const files = testFiles(TESTS);
    expect(files.length).toBeGreaterThan(300);
    const offenders = files
      .map((f) => ({
        f: relative(TESTS, f).split("\\").join("/"),
        n: unshieldedApps(readFileSync(f, "utf8")),
      }))
      .filter((o) => o.n > 0)
      .map((o) => `${o.f} (${o.n})`);
    expect(offenders).toEqual([]);
  });
});
