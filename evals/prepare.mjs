#!/usr/bin/env node
/**
 * Create a task workspace for an agent: template + `tasks/<id>/start`, node_modules linked to
 * arc's. `--solution` overlays the reference solution (what self-test grades).
 *
 * Usage: node evals/prepare.mjs <taskId> <dest> [--solution]
 */

import { resolve } from "node:path";
import { prepareWorkspace } from "./lib/harness.mjs";

const args = process.argv.slice(2);
const [taskId, dest] = args.filter((a) => !a.startsWith("--"));
if (!taskId || !dest) {
  console.error("usage: node evals/prepare.mjs <taskId> <dest> [--solution]");
  process.exit(2);
}
console.log(prepareWorkspace(taskId, resolve(dest), { solution: args.includes("--solution") }));
