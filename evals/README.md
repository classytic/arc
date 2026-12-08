# Agent evals

Eight fixed tasks an agent does in a small arc app, graded by `tsc`, a hidden vitest check and
`arc doctor --json`. Record tokens, tool calls and first-pass rate per arc release; items of
`designs/agent-first-2026-12.md` are kept or reverted by whether these move.

Outside the release gate: `npm test`, `prepublishOnly` and vitest's default run never touch
`evals/` (`vitest.config.ts` excludes `evals/**`).

## Requirements

- A built arc: `dist/` is what the workspaces import and what `bin/arc.js doctor` runs. Grade
  against the build you mean to measure; a `src/` newer than `dist/` is not what gets graded.
- arc's own `node_modules` installed. Nothing is installed per workspace: `node_modules` in a
  workspace is one link to a tree under the OS temp dir whose entries link into arc's
  `node_modules`, with `@classytic/arc` as the tarball ships it (`files`: dist, bin, skills, llms.txt, linked to this repo, so `evals/` is not reachable from a workspace).
- Node >= 22.18 (type stripping): doctor imports the workspace's `.ts` entry directly.

## Layout

```
evals/
  template/              package.json, tsconfig, vitest config shared by every workspace
  tasks/<id>/
    task.md              the prompt the agent gets
    task.json            optional: { entry, doctorForbid: [doctor codes that fail the task] }
    start/               the workspace the agent starts from (overlaid on template/)
    check.test.ts        hidden; the grader copies it in as eval-check.test.ts
    solution/            reference solution, overlaid on start/
  prepare.mjs            make a workspace for a task
  grade.mjs              grade one workspace
  run.mjs                grade a directory of agent runs, write results/<arcVersion>.{json,md}
  self-test.mjs          prove the grader fails every start and passes every solution
  results/               one report per arc version
```

| task | asks for |
|---|---|
| soft-delete-admin | a resource with public reads, admin-only writes, recoverable deletes |
| custom-route-body | a custom POST route with a validated, trimmed, defaulted body |
| action-no-payload | an action that takes no input and rejects extra fields |
| http-mcp-split | one HTTP-only route and one MCP-only tool |
| boot-failure-typo | fix a `config-unknown-key` boot error from its message alone |
| idempotency-key-reused | fix a client that gets 422 `arc.idempotency_key_reused` |
| test-with-createtestapp | write tests with `createTestApp`; graded by mutation |
| deprecation-disabled-routes | move off `disabledRoutes` without changing the API |

## Commands

```sh
node evals/prepare.mjs <taskId> <dir> [--solution]
node evals/grade.mjs <workspace> <taskId> [--logs]
node evals/run.mjs <runsDir> [--out <dir>] [--version <label>]
node evals/self-test.mjs [taskId ...] [--logs] [--keep]
```

`grade.mjs` prints one line, `{ task, tsc, test, doctor: { fail, warn }, pass }` (exit 0 on
pass). `pass` = `tsc --noEmit` clean, the check passes, doctor reports no `fail` and none of
the task's `doctorForbid` codes. A doctor run that never scanned the entry counts as a fail.

## Runner contract

The agent runner is not included. Any runner works if it:

1. runs `node evals/prepare.mjs <taskId> <workspace>` and starts the agent in `<workspace>`
   with `tasks/<taskId>/task.md` as the user message (never the check or the solution);
2. lets the agent finish without grader feedback (one attempt is one run);
3. writes one JSON file per run into a runs directory:

```json
{ "task": "custom-route-body", "tokens": 48211, "toolCalls": 14, "workspace": "../ws/custom-route-body-1" }
```

`workspace` may be relative to the JSON file; `model` and `durationMs` are kept if present.
Then `node evals/run.mjs <runsDir>` grades every run and writes the report: per task the
number of runs, first-pass rate (share of runs whose handed-back workspace passes), median
tokens and median tool calls.

## Adding a task

Write `task.md` as a user request with no hint at the API to use, a `start/` that passes `tsc`,
a `check.test.ts` that tests behaviour (not source text), and a `solution/`. Then
`node evals/self-test.mjs <id>` must show start FAIL and solution PASS. Try a plausible wrong
fix too: it must fail.
