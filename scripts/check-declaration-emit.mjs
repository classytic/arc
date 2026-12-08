#!/usr/bin/env node
/**
 * Every type `defineResource` infers is nameable by a declaration-emitting consumer that imports
 * one entry: compiles each `tests/declaration-consumer/tsconfig.<entry>.json` program (unannotated
 * factories returning `defineResource(...)`, `declaration: true`) against a copy of `dist/`
 * installed in a temp consumer's `node_modules`, so a TS2883 fails arc's build, not a spine build.
 * One program per entry: tsc names a type through any subpath the program already imports. Inside
 * the repo tsc reaches arc's own `dist/` by name and names a chunk by relative path, so it passes.
 *
 * Run: node scripts/check-declaration-emit.mjs   (part of `npm run build`)
 */
import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import process from "node:process";

const ROOT = process.cwd();
const FIXTURE = path.join(ROOT, "tests", "declaration-consumer");
/** Program -> the emitted declaration file and the unannotated factory it must declare. */
const PROGRAMS = {
  "tsconfig.root.json": { dts: "resources.d.ts", factory: "createDraftResource" },
  "tsconfig.core.json": { dts: "core-resources.d.ts", factory: "createCoreNoteResource" },
};

/** What a resource's declaration records must be derived; a zod schema type or JSON Schema is raw config. */
const RAW_CONFIG = /\bZod[A-Z]\w*|\bJSONSchema\b/;

if (!existsSync(path.join(ROOT, "dist", "index.d.mts"))) {
  console.error("[check-declaration-emit] dist/index.d.mts is missing: build first");
  process.exit(1);
}

/** A temp consumer: its node_modules links arc's dependencies and holds a copy of the package. */
function installConsumer() {
  const work = mkdtempSync(path.join(tmpdir(), "arc-declaration-consumer-"));
  const modules = path.join(work, "node_modules");
  const link = (from, to) => symlinkSync(from, to, "junction");
  for (const entry of readdirSync(path.join(ROOT, "node_modules"))) {
    if (entry.startsWith(".")) continue;
    const from = path.join(ROOT, "node_modules", entry);
    mkdirSync(modules, { recursive: true });
    if (!entry.startsWith("@")) {
      link(from, path.join(modules, entry));
      continue;
    }
    mkdirSync(path.join(modules, entry), { recursive: true });
    for (const pkg of readdirSync(from)) {
      if (`${entry}/${pkg}` !== "@classytic/arc") link(path.join(from, pkg), path.join(modules, entry, pkg));
    }
  }
  const installed = path.join(modules, "@classytic", "arc");
  mkdirSync(installed, { recursive: true });
  cpSync(path.join(ROOT, "package.json"), path.join(installed, "package.json"));
  cpSync(path.join(ROOT, "dist"), path.join(installed, "dist"), { recursive: true });
  cpSync(FIXTURE, work, { recursive: true });
  return work;
}

const work = installConsumer();
const failures = [];
try {
  const tsc = path.join(ROOT, "node_modules", "typescript", "bin", "tsc");
  for (const [project, { dts, factory }] of Object.entries(PROGRAMS)) {
    const out = path.join(work, "out", project);
    const run = spawnSync(process.execPath, [tsc, "-p", path.join(work, project), "--outDir", out], {
      encoding: "utf8",
    });
    const emitted = path.join(out, dts);
    if (run.status !== 0) failures.push(`${project}:\n${`${run.stdout}${run.stderr}`.trim()}`);
    else if (!existsSync(emitted) || !readFileSync(emitted, "utf8").includes(`function ${factory}`)) {
      failures.push(`${project}: no declaration emitted for ${factory}`);
    }
  }
} finally {
  rmSync(work, { recursive: true, force: true });
}
if (failures.length > 0) {
  console.error(`[check-declaration-emit] a consumer cannot emit declarations:\n${failures.join("\n")}`);
  process.exit(1);
}
console.log(
  `[check-declaration-emit] OK: ${Object.keys(PROGRAMS).length} single-entry consumer programs emit declarations`,
);
