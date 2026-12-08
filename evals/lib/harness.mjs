/**
 * Shared plumbing for the eval scripts: paths, the linked dependency tree, workspace setup
 * and grading. Nothing here installs from the network; every dependency resolves to the arc
 * repo's own node_modules, and `@classytic/arc` resolves to the arc repo itself (its dist/).
 */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const EVALS = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const ARC = resolve(EVALS, "..");
export const TASKS = join(EVALS, "tasks");
export const TEMPLATE = join(EVALS, "template");
const ARC_MODULES = join(ARC, "node_modules");

/** The file the grader copies the hidden check to, inside the workspace. */
export const CHECK_FILE = "eval-check.test.ts";

const LINK_TYPE = process.platform === "win32" ? "junction" : "dir";

export function arcVersion() {
  return JSON.parse(readFileSync(join(ARC, "package.json"), "utf8")).version;
}

export function taskIds() {
  return readdirSync(TASKS, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort();
}

/** `tasks/<id>/task.json`, with defaults: doctor entry and doctor codes that fail the task. */
export function taskConfig(taskId) {
  const dir = join(TASKS, taskId);
  if (!existsSync(join(dir, "task.md"))) throw new Error(`unknown task '${taskId}'`);
  const file = join(dir, "task.json");
  const own = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
  return { entry: "src/resources.ts", doctorForbid: [], ...own, dir };
}

function isLink(path) {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

function link(target, path) {
  if (existsSync(path)) return;
  if (isLink(path)) unlinkSync(path); // dangling link: remove the link only
  symlinkSync(target, path, LINK_TYPE);
}

/**
 * `@classytic/arc` as the tarball ships it: the `files` of package.json, with `dist`, `bin` and
 * `skills` linked to this repo. Linking the repo root would hand the agent `evals/` (checks
 * and solutions) through node_modules.
 */
function arcPackage(dir) {
  if (isLink(dir)) unlinkSync(dir);
  mkdirSync(dir, { recursive: true });
  const pkg = JSON.parse(readFileSync(join(ARC, "package.json"), "utf8"));
  cpSync(join(ARC, "package.json"), join(dir, "package.json"));
  for (const entry of pkg.files ?? []) {
    const src = join(ARC, entry);
    if (!existsSync(src)) continue;
    if (lstatSync(src).isDirectory()) link(src, join(dir, entry));
    else cpSync(src, join(dir, entry));
  }
}

/**
 * A node_modules tree outside the repo whose entries link into arc's node_modules, plus
 * `@classytic/arc` (see `arcPackage`). Kept outside the repo so no repo scan meets the
 * arc -> node_modules -> arc cycle. Rebuilt entry by entry, so it follows arc's installs.
 */
export function depsDir() {
  if (!existsSync(ARC_MODULES)) throw new Error(`${ARC_MODULES} missing: install arc's deps first`);
  const hash = createHash("sha1").update(ARC).digest("hex").slice(0, 10);
  const root = join(tmpdir(), "arc-evals", hash, "node_modules");
  mkdirSync(root, { recursive: true });
  for (const entry of readdirSync(ARC_MODULES, { withFileTypes: true })) {
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
    if (entry.name === ".cache") continue;
    const src = join(ARC_MODULES, entry.name);
    if (entry.name.startsWith("@")) {
      mkdirSync(join(root, entry.name), { recursive: true });
      for (const child of readdirSync(src)) link(join(src, child), join(root, entry.name, child));
    } else {
      link(src, join(root, entry.name));
    }
  }
  mkdirSync(join(root, "@classytic"), { recursive: true });
  arcPackage(join(root, "@classytic", "arc"));
  return root;
}

/** Give a workspace its `node_modules` (one link to the shared tree). */
export function linkWorkspace(ws) {
  link(depsDir(), join(ws, "node_modules"));
}

/** Copy template + the task's start (+ its solution) into `dest`, and link node_modules. */
export function prepareWorkspace(taskId, dest, { solution = false } = {}) {
  const { dir } = taskConfig(taskId);
  if (existsSync(dest) && readdirSync(dest).length > 0) {
    throw new Error(`${dest} is not empty`);
  }
  mkdirSync(dest, { recursive: true });
  cpSync(TEMPLATE, dest, { recursive: true });
  cpSync(join(dir, "start"), dest, { recursive: true });
  if (solution) cpSync(join(dir, "solution"), dest, { recursive: true });
  linkWorkspace(dest);
  return dest;
}

function run(cmd, args, cwd, timeout = 300_000) {
  const r = spawnSync(cmd, args, {
    cwd,
    encoding: "utf8",
    timeout,
    env: { ...process.env, NO_COLOR: "1", FORCE_COLOR: "0", CI: "1" },
    maxBuffer: 64 * 1024 * 1024,
  });
  const stdout = r.stdout ?? "";
  return { code: r.status ?? 1, stdout, out: `${stdout}${r.stderr ?? ""}`, error: r.error };
}

function tail(text, lines = 30) {
  return text.trim().split(/\r?\n/).slice(-lines).join("\n");
}

/** Doctor's JSON on stdout: from the `{` that opens `checks` to the closing `}` line. */
function parseDoctor(stdout) {
  const start = stdout.indexOf('{\n  "checks"');
  const end = stdout.indexOf("\n}", start);
  if (start < 0 || end < 0) return null;
  try {
    return JSON.parse(stdout.slice(start, end + 2));
  } catch {
    return null;
  }
}

/**
 * Grade one workspace: copy the hidden check in, run tsc, vitest on the check, and
 * `arc doctor <entry> --json`. `pass` = tsc and the check pass, doctor reports no `fail`
 * and none of the task's forbidden codes.
 */
export function gradeWorkspace(wsIn, taskId) {
  const ws = resolve(wsIn);
  const cfg = taskConfig(taskId);
  linkWorkspace(ws);
  cpSync(join(cfg.dir, "check.test.ts"), join(ws, CHECK_FILE));

  const tscRun = run(process.execPath, [join(ARC_MODULES, "typescript", "bin", "tsc"), "-p", ws, "--pretty", "false"], ws);
  const testRun = run(
    process.execPath,
    [join(ARC_MODULES, "vitest", "vitest.mjs"), "run", CHECK_FILE, "--reporter=dot"],
    ws,
  );

  const doctorRun = run(process.execPath, [join(ARC, "bin", "arc.js"), "doctor", cfg.entry, "--json"], ws);
  const parsedReport = parseDoctor(doctorRun.stdout.replace(/\r\n/g, "\n"));
  // A report that never scanned the entry is not a pass: the scan must have run.
  const scanned = parsedReport?.checks?.some((c) =>
    ["doctor-resource-scan", "doctor-entry-load-failed"].includes(c.code),
  );
  const report = scanned ? parsedReport : null;
  const checks = report?.checks ?? [];
  const failing = checks.filter((c) => c.status === "fail").map((c) => c.code);
  const forbidden = checks
    .filter((c) => c.status !== "pass" && cfg.doctorForbid.includes(c.code))
    .map((c) => c.code);
  const doctor = {
    fail: report ? failing.length : 1,
    warn: checks.filter((c) => c.status === "warn").length,
    ...(report ? {} : { error: tail(doctorRun.out, 10) }),
    ...(failing.length ? { failCodes: failing } : {}),
    ...(forbidden.length ? { forbidden } : {}),
  };

  const tsc = tscRun.code === 0;
  const test = testRun.code === 0;
  return {
    task: taskId,
    tsc,
    test,
    doctor,
    pass: tsc && test && doctor.fail === 0 && forbidden.length === 0,
    logs: {
      ...(tsc ? {} : { tsc: tail(tscRun.out) }),
      ...(test ? {} : { test: tail(testRun.out, 40) }),
    },
  };
}

/** Delete a workspace: its node_modules link first (never the link target), then the rest. */
export function removeWorkspace(ws) {
  try {
    unlinkSync(join(ws, "node_modules"));
  } catch {
    // no link
  }
  rmSync(ws, { recursive: true, force: true });
}

/** Fresh scratch dir under the OS temp dir. */
export function scratch(label) {
  const dir = join(tmpdir(), "arc-evals", "work", `${label}-${process.pid}-${Date.now()}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

