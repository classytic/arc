#!/usr/bin/env node
/**
 * Grade a directory of agent runs and record them for this arc version.
 *
 * Input: `<resultsDir>/*.json`, one per agent run, written by any runner:
 *   { "task": "<taskId>", "tokens": 123456, "toolCalls": 17, "workspace": "<abs or relative path>" }
 * (`workspace` relative to the JSON file; optional `model`, `durationMs` pass through.)
 *
 * Output: `evals/results/<arcVersion>.json` (every graded run) and `.md` (per task: runs,
 * first-pass rate, median tokens, median tool calls). A run counts toward first-pass when the
 * grader passes the workspace the agent handed back, with no grader feedback in between.
 *
 * Usage: node evals/run.mjs <resultsDir> [--out <dir>] [--version <label>]
 */

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { arcVersion, EVALS, gradeWorkspace, taskIds } from "./lib/harness.mjs";

const args = process.argv.slice(2);
const flag = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const positional = args.filter((a, i) => !a.startsWith("--") && !args[i - 1]?.startsWith("--"));
const resultsDir = positional[0];
if (!resultsDir) {
  console.error("usage: node evals/run.mjs <resultsDir> [--out <dir>] [--version <label>]");
  process.exit(2);
}
const outDir = resolve(flag("--out") ?? join(EVALS, "results"));
const version = flag("--version") ?? arcVersion();
const known = new Set(taskIds());

const median = (xs) => {
  const s = xs.filter((x) => typeof x === "number" && Number.isFinite(x)).sort((a, b) => a - b);
  if (s.length === 0) return null;
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

const runs = [];
const files = readdirSync(resolve(resultsDir)).filter((f) => f.endsWith(".json")).sort();
if (files.length === 0) {
  console.error(`no *.json run files in ${resultsDir}`);
  process.exit(1);
}
for (const f of files) {
  const file = resolve(resultsDir, f);
  const run = JSON.parse(readFileSync(file, "utf8"));
  if (!known.has(run.task)) throw new Error(`${f}: unknown task '${run.task}'`);
  if (typeof run.workspace !== "string") throw new Error(`${f}: missing 'workspace'`);
  const { logs: _logs, ...grade } = gradeWorkspace(resolve(dirname(file), run.workspace), run.task);
  console.log(JSON.stringify(grade));
  runs.push({
    file: f,
    task: run.task,
    tokens: run.tokens ?? null,
    toolCalls: run.toolCalls ?? null,
    ...(run.model ? { model: run.model } : {}),
    ...(run.durationMs !== undefined ? { durationMs: run.durationMs } : {}),
    grade,
  });
}

const summarize = (rs) => ({
  runs: rs.length,
  firstPassRate: rs.length ? rs.filter((r) => r.grade.pass).length / rs.length : null,
  medianTokens: median(rs.map((r) => r.tokens)),
  medianToolCalls: median(rs.map((r) => r.toolCalls)),
});
const tasks = [...known]
  .filter((id) => runs.some((r) => r.task === id))
  .map((id) => ({ task: id, ...summarize(runs.filter((r) => r.task === id)) }));
const overall = summarize(runs);

mkdirSync(outDir, { recursive: true });
const report = { arcVersion: version, gradedAt: new Date().toISOString(), overall, tasks, runs };
writeFileSync(join(outDir, `${version}.json`), `${JSON.stringify(report, null, 2)}\n`);

const pct = (x) => (x === null ? "-" : `${Math.round(x * 100)}%`);
const num = (x) => (x === null ? "-" : String(Math.round(x)));
const md = [
  `# arc ${version}`,
  "",
  "| task | runs | first-pass | median tokens | median tool calls |",
  "|---|---|---|---|---|",
  ...tasks.map(
    (t) =>
      `| ${t.task} | ${t.runs} | ${pct(t.firstPassRate)} | ${num(t.medianTokens)} | ${num(t.medianToolCalls)} |`,
  ),
  `| **all** | ${overall.runs} | ${pct(overall.firstPassRate)} | ${num(overall.medianTokens)} | ${num(overall.medianToolCalls)} |`,
  "",
];
writeFileSync(join(outDir, `${version}.md`), md.join("\n"));
console.log(md.join("\n"));
console.log(`wrote ${join(outDir, `${version}.json`)} and .md`);
