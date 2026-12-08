/**
 * Every way the server process ends writes ONE structured `PROCESS_EXIT` line with its code and
 * cause before the process is gone, including a dependency"s bare `process.exit(1)`. Runs real
 * child processes: an exit is only observable from outside.
 */
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const fixture = fileURLToPath(new URL("./fixtures/exit-scenario.ts", import.meta.url));

const entry = (name: string) => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));

function run(scenario: string, file = fixture) {
  const r = spawnSync(process.execPath, [file, scenario], { encoding: "utf8", timeout: 30_000 });
  const lines = `${r.stdout}\n${r.stderr}`
    .split("\n")
    .filter((l) => l.startsWith("{"))
    .map((l) => JSON.parse(l) as Record<string, unknown>)
    .filter((l) => l.marker === "PROCESS_EXIT");
  return { code: r.status, lines, stderr: r.stderr };
}

describe("process exit report", () => {
  it("names a bare process.exit(1) with the stack that called it", () => {
    const { code, lines } = run("library-exit");
    expect(code).toBe(1);
    expect(lines).toEqual([
      expect.objectContaining({ level: "fatal", code: 1, cause: "process.exit" }),
    ]);
    expect(String(lines[0]?.stack)).toContain("exit-scenario");
  });

  it("names an unhandled rejection with its message", () => {
    const { code, lines } = run("unhandled-rejection");
    expect(code).toBe(1);
    expect(lines).toEqual([
      expect.objectContaining({
        level: "fatal",
        code: 1,
        cause: "error",
        kind: "unhandledRejection",
        error: "A VAT leg dated 2026-12 cannot be moved to 2027-01",
      }),
    ]);
  });

  it("names an uncaught exception with its message", () => {
    const { code, lines } = run("uncaught-exception");
    expect(code).toBe(1);
    expect(lines).toEqual([
      expect.objectContaining({
        level: "fatal",
        code: 1,
        cause: "error",
        error: "subscriber blew up",
      }),
    ]);
  });

  it("says a clean exit is clean", () => {
    const { code, lines } = run("drain");
    expect(code).toBe(0);
    expect(lines).toEqual([expect.objectContaining({ level: "info", code: 0 })]);
  });

  it("an env loader that throws while the entry's imports load is a logged cause, not a silent kill", () => {
    const { code, lines } = run("", entry("entry-env-failure.ts"));
    expect(code).toBe(1);
    expect(lines).toEqual([
      expect.objectContaining({
        level: "fatal",
        code: 1,
        cause: "error",
        error: "NODE_ENV 'bogus' is not a known environment",
      }),
    ]);
  });

  it("runs the close the app set after the report was installed", () => {
    const { code, lines, stderr } = run("", entry("entry-late-close.ts"));
    expect(code).toBe(1);
    expect(stderr).toContain("CLOSED");
    expect(lines).toEqual([
      expect.objectContaining({ cause: "error", error: "after the server started" }),
    ]);
  });

  it("refuses a second close: one shutdown path, never a silent replace", () => {
    const { code, stderr } = run("set-twice", entry("entry-late-close.ts"));
    expect(code).toBe(1);
    expect(stderr).toContain("setProcessExitClose: a close is already set");
  });
});
