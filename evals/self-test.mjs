#!/usr/bin/env node
/**
 * Proves the grader is not blind: for every task, the untouched start must FAIL and
 * start + solution must PASS. Prints a table; exit code 1 on any mismatch.
 *
 * Usage: node evals/self-test.mjs [taskId ...] [--logs] [--keep]
 */

import { rmSync } from "node:fs";
import { join } from "node:path";
import {
  gradeWorkspace,
  prepareWorkspace,
  removeWorkspace,
  scratch,
  taskIds,
} from "./lib/harness.mjs";

const args = process.argv.slice(2);
const only = args.filter((a) => !a.startsWith("--"));
const ids = only.length ? only : taskIds();
const root = scratch("self-test");

const rows = [];
for (const id of ids) {
  const start = gradeWorkspace(prepareWorkspace(id, join(root, id, "start")), id);
  const solved = gradeWorkspace(prepareWorkspace(id, join(root, id, "solution"), { solution: true }), id);
  const ok = !start.pass && solved.pass;
  rows.push({ id, start, solved, ok });
  if (args.includes("--logs") && !ok) console.error(JSON.stringify({ id, start, solved }, null, 2));
}

const cell = (g) =>
  `${g.pass ? "PASS" : "FAIL"} (tsc ${g.tsc ? "ok" : "x"}, test ${g.test ? "ok" : "x"}, doctor ${g.doctor.fail}f/${g.doctor.warn}w${g.doctor.forbidden ? ` forbidden ${g.doctor.forbidden.join(",")}` : ""})`;
console.log("| task | start (must FAIL) | start + solution (must PASS) | ok |");
console.log("|---|---|---|---|");
for (const r of rows) console.log(`| ${r.id} | ${cell(r.start)} | ${cell(r.solved)} | ${r.ok ? "yes" : "NO"} |`);

if (!args.includes("--keep")) {
  for (const id of ids) for (const side of ["start", "solution"]) removeWorkspace(join(root, id, side));
  rmSync(root, { recursive: true, force: true });
}
else console.log(`\nworkspaces kept in ${root}`);
process.exitCode = rows.every((r) => r.ok) ? 0 : 1;
