/**
 * `arc agents-md [--check]`: keep the arc block in the app's AGENTS.md equal to the one for the
 * installed arc. The block is rendered from the installed `llms.txt`, so it cannot drift from the
 * skill; everything outside the markers is the app's own and is never touched.
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const AGENT_RULES_BEGIN = "<!-- BEGIN:arc-agent-rules -->";
export const AGENT_RULES_END = "<!-- END:arc-agent-rules -->";

/** The installed `@classytic/arc` root: the nearest package.json named so, walking up from here. */
export function arcPackageRoot(from = dirname(fileURLToPath(import.meta.url))): string {
  let dir = from;
  for (;;) {
    const pkg = join(dir, "package.json");
    if (existsSync(pkg)) {
      try {
        if (JSON.parse(readFileSync(pkg, "utf8")).name === "@classytic/arc") return dir;
      } catch {
        // unreadable package.json: keep walking
      }
    }
    const parent = dirname(dir);
    if (parent === dir)
      throw new Error("arc agents-md: cannot locate the @classytic/arc package root");
    dir = parent;
  }
}

/** The lines of `## heading` up to the next `## `, or of the first table block when `heading` is null. */
function section(text: string, heading: string | null): string[] {
  const lines = text.split(/\r?\n/);
  if (heading === null) {
    const start = lines.findIndex((l) => l.startsWith("| Need |"));
    if (start < 0) return [];
    const end = lines.findIndex((l, i) => i > start && !l.startsWith("|"));
    return lines.slice(start, end < 0 ? undefined : end);
  }
  const start = lines.findIndex((l) => l.trim() === `## ${heading}`);
  if (start < 0) return [];
  const end = lines.findIndex((l, i) => i > start && l.startsWith("## "));
  return lines
    .slice(start + 1, end < 0 ? undefined : end)
    .filter((l, i, all) => l.trim() || (i > 0 && i < all.length - 1));
}

/** The managed block, from the installed `llms.txt`. */
export function renderAgentRulesBlock(llmsText: string): string {
  const table = section(llmsText, null);
  const bite = section(llmsText, "Conventions that bite").filter((l) => l.trim());
  if (table.length === 0) throw new Error("arc agents-md: llms.txt has no `| Need | Use |` table");
  return [
    AGENT_RULES_BEGIN,
    "",
    "## This is an @classytic/arc app: resources are declared, not hand-rolled",
    "",
    "Read `node_modules/@classytic/arc/dist/agent-docs/llms.txt` (the docs for the installed version) and",
    "`node_modules/@classytic/arc/skills/arc/SKILL.md` before writing arc code. A boot error names",
    "its code, a `fix:` line and a `docs:` anchor; follow them. `npx arc doctor <entry> --json`",
    "lists arc pitfalls in this app. `npx arc agents-md` restores this block after an upgrade.",
    "",
    ...table,
    "",
    "### Conventions that bite",
    "",
    ...bite,
    "",
    AGENT_RULES_END,
  ].join("\n");
}

/** `existing` with the block replaced (or prepended when it has none). */
export function upsertAgentRules(existing: string | undefined, block: string): string {
  if (!existing) return `${block}\n`;
  const start = existing.indexOf(AGENT_RULES_BEGIN);
  const end = existing.indexOf(AGENT_RULES_END);
  if (start >= 0 && end > start) {
    return existing.slice(0, start) + block + existing.slice(end + AGENT_RULES_END.length);
  }
  return `${block}\n\n${existing}`;
}

/** The block for the arc this CLI belongs to. */
export function currentAgentRulesBlock(): string {
  return renderAgentRulesBlock(readFileSync(join(arcPackageRoot(), "llms.txt"), "utf8"));
}

export async function agentsMd(args: string[] = []): Promise<void> {
  const check = args.includes("--check");
  const target = resolve(process.cwd(), args.find((a) => !a.startsWith("--")) ?? "AGENTS.md");
  const existing = existsSync(target) ? readFileSync(target, "utf8") : undefined;
  const next = upsertAgentRules(existing, currentAgentRulesBlock());
  if (existing === next) {
    process.stdout.write(`arc agents-md: ${target} is current\n`);
    return;
  }
  if (check) {
    process.stderr.write(
      `arc agents-md: ${target} is stale or missing the arc block; run \`npx arc agents-md\`\n`,
    );
    process.exitCode = 1;
    return;
  }
  writeFileSync(target, next);
  process.stdout.write(`arc agents-md: wrote the arc block to ${target}\n`);
}
