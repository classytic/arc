#!/usr/bin/env node
/**
 * Grade one agent workspace against one task. Prints one JSON line:
 * `{ task, tsc, test, doctor: { fail, warn }, pass }`; `--logs` adds the failing output.
 * Exit code 0 when `pass`. Needs a built arc (`dist/`), since `arc doctor` runs from it.
 *
 * Usage: node evals/grade.mjs <workspace> <taskId> [--logs]
 */

import { gradeWorkspace } from "./lib/harness.mjs";

const args = process.argv.slice(2);
const [workspace, taskId] = args.filter((a) => !a.startsWith("--"));
if (!workspace || !taskId) {
  console.error("usage: node evals/grade.mjs <workspace> <taskId> [--logs]");
  process.exit(2);
}
const { logs, ...result } = gradeWorkspace(workspace, taskId);
console.log(JSON.stringify(args.includes("--logs") ? { ...result, logs } : result));
process.exitCode = result.pass ? 0 : 1;
