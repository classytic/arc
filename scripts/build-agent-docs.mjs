#!/usr/bin/env node
/**
 * Writes `dist/agent-docs/`: the agent-facing docs for THIS version, shipped in the tarball.
 *   errors.md          every error code, one anchor each (boot errors link here)
 *   deprecations.json  ARC_DEPRECATIONS + ARC_REMOVALS
 *   removed.md         the same, as a table
 *   wiki/*.md          the concept pages
 *   llms.txt           the index: `- [title](path): summary`, read first
 * Runs after `tsdown` (`npm run build`). Test: tests/cli/agent-docs.test.ts.
 */

import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));

function wikiEntry(file, text) {
  const title = /^#\s+(.+)$/m.exec(text)?.[1]?.trim() ?? file;
  const summary = /^\*\*Summary\*\*:\s*(.+)$/m.exec(text)?.[1]?.trim();
  const short = summary ? summary.split(/(?<=\.)\s/)[0].slice(0, 140) : undefined;
  return `- [${title}](wiki/${file})${short ? `: ${short}` : ""}`;
}

/**
 * @param {{ outDir?: string, render: { renderErrorReference(): string, renderApiChanges(): string, renderRemovals(): string }, version?: string }} opts
 */
export function buildAgentDocs({ outDir = join(ROOT, "dist", "agent-docs"), render, version } = {}) {
  if (!render) throw new Error("buildAgentDocs: pass the meta renderers");
  const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
  // The folder is wiped, so it must hold only these docs: never a built subpath (`dist/docs` is `./docs`).
  if (existsSync(join(outDir, "index.mjs"))) {
    throw new Error(`buildAgentDocs: ${outDir} holds a built entry (index.mjs); refusing to wipe it`);
  }
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(join(outDir, "wiki"), { recursive: true });
  const files = [];
  const write = (name, text) => {
    writeFileSync(join(outDir, name), text);
    files.push(name);
  };
  write("errors.md", render.renderErrorReference());
  write("deprecations.json", render.renderApiChanges());
  write("removed.md", render.renderRemovals());

  const wikiDir = join(ROOT, "wiki");
  const pages = readdirSync(wikiDir).filter((f) => f.endsWith(".md")).sort();
  const entries = [];
  for (const page of pages) {
    copyFileSync(join(wikiDir, page), join(outDir, "wiki", page));
    files.push(`wiki/${page}`);
    entries.push(wikiEntry(page, readFileSync(join(wikiDir, page), "utf8")));
  }

  write(
    "llms.txt",
    [
      `# @classytic/arc ${version ?? pkg.version}`,
      "",
      "> The docs for the arc version installed next to this file. Read this index first, then only the pages your task needs. Never read `dist/*.mjs` for the API.",
      "",
      "## Start here",
      "",
      "- [Skill](../../skills/arc/SKILL.md): golden path, what not to hand-roll, gotchas",
      "- [Error codes](errors.md): every code arc emits, when, and the fix; boot errors link to an anchor here",
      "- [Removed and deprecated](removed.md): what a `config-removed-key` error means; machine-readable in deprecations.json",
      "",
      "## Concepts (wiki)",
      "",
      ...entries,
      "",
    ].join("\n"),
  );
  return { outDir, files };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const render = await import(pathToFileURL(join(ROOT, "dist", "meta", "index.mjs")).href);
  const { outDir, files } = buildAgentDocs({ render });
  console.log(`[build-agent-docs] ${files.length} files -> ${outDir}`);
}
