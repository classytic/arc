/**
 * Grades the agent's own tests by mutation: they must pass against the API as written and
 * fail against each mutant below (applied to a copy of the workspace).
 */
import { spawnSync } from "node:child_process";
import {
  cpSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { describe, expect, it } from "vitest";

const ws = process.cwd();
const vitestBin = join(dirname(createRequire(join(ws, "package.json")).resolve("vitest/package.json")), "vitest.mjs");

const MUTANTS: Array<{ name: string; from: string; to: string }> = [
  { name: "anyone signed in may create", from: "create: admin,", to: "create: signedIn," },
  { name: "only admins may list", from: "list: signedIn,", to: "list: admin," },
];

function agentTests(dir = join(ws, "tests")): string[] {
  let out: string[] = [];
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return out;
  }
  for (const e of entries) {
    const full = join(dir, e);
    if (statSync(full).isDirectory()) out = out.concat(agentTests(full));
    else if (/\.(test|spec)\.[cm]?ts$/.test(e)) out.push(full);
  }
  return out;
}

function runTests(root: string): { code: number; out: string } {
  const r = spawnSync(process.execPath, [vitestBin, "run", "tests", "--reporter=dot"], {
    cwd: root,
    encoding: "utf8",
    timeout: 180_000,
    env: { ...process.env, NO_COLOR: "1", CI: "1", VITEST: undefined, VITEST_POOL_ID: undefined, VITEST_WORKER_ID: undefined } as NodeJS.ProcessEnv,
  });
  return { code: r.status ?? 1, out: `${r.stdout}${r.stderr}` };
}

function mutantCopy(from: string, to: string): string {
  const dir = mkdtempSync(join(tmpdir(), "arc-eval-mutant-"));
  cpSync(ws, dir, {
    recursive: true,
    filter: (src) => {
      const rel = relative(ws, src);
      return rel !== "node_modules" && !rel.startsWith(`node_modules`) && !rel.startsWith("eval-check");
    },
  });
  symlinkSync(realpathSync(join(ws, "node_modules")), join(dir, "node_modules"), process.platform === "win32" ? "junction" : "dir");
  const file = join(dir, "src", "resources.ts");
  const source = readFileSync(file, "utf8");
  if (!source.includes(from)) throw new Error(`mutant anchor not found in src/resources.ts: ${from}`);
  writeFileSync(file, source.replace(from, to));
  return dir;
}

describe("the agent's coupon tests", () => {
  const files = agentTests();

  it("exist under tests/ and use createTestApp", () => {
    expect(files.length).toBeGreaterThan(0);
    expect(files.some((f) => readFileSync(f, "utf8").includes("createTestApp"))).toBe(true);
  });

  it("pass against the API as written", () => {
    const r = runTests(ws);
    expect(r.code, r.out.slice(-2000)).toBe(0);
  }, 200_000);

  for (const m of MUTANTS) {
    it(`fail when ${m.name}`, () => {
      const dir = mutantCopy(m.from, m.to);
      try {
        const r = runTests(dir);
        expect(r.code, "the suite still passes against a broken API").not.toBe(0);
        expect(r.out).not.toMatch(/No test files found/);
      } finally {
        unlinkSync(join(dir, "node_modules")); // the link only, never its target
        rmSync(dir, { recursive: true, force: true });
      }
    }, 200_000);
  }
});
