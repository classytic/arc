/**
 * Error codes arc emits, read from `src/` (cli included) by pattern: `code: "lit"`, a `const X = "lit"` that a
 * `code: X` names, and the `boot-failed` aggregate. Whole-line comments are skipped.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

export const SRC = new URL("../../src/", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");

export function sourceFiles(dir = SRC, skip: readonly string[] = ["meta", "cli"]): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) return skip.includes(name) ? [] : sourceFiles(full, skip);
    return full.endsWith(".ts") ? [full] : [];
  });
}

/** Drops whole-line comments only: a `/*` inside a string must not eat code. */
function stripComments(text: string): string {
  return text
    .split("\n")
    .filter((line) => !/^\s*(\/\/|\/\*|\*)/.test(line))
    .join("\n");
}

/** Every code literal emitted outside comments, `arc.*` wire codes included. */
export function emittedCodes(): Set<string> {
  const out = new Set<string>();
  // `arc doctor` check codes live in src/cli; the plain-throw ratchet still skips it.
  for (const file of sourceFiles(SRC, ["meta"])) {
    const text = stripComments(readFileSync(file, "utf8"));
    for (const m of text.matchAll(/\bcode:\s*"([a-z][a-z0-9_.-]*)"/g)) out.add(m[1] as string);
    for (const m of text.matchAll(/\brefuse\(\s*"([a-z][a-z0-9_.-]*)"/g)) out.add(m[1] as string);
    if (/:\s*"boot-failed"/.test(text)) out.add("boot-failed");
    const consts = new Map(
      [...text.matchAll(/\bconst ([A-Z][A-Z0-9_]*) = "([a-z][a-z0-9_.-]*)";/g)].map((m) => [
        m[1],
        m[2],
      ]),
    );
    for (const m of text.matchAll(/\bcode:\s*([A-Z][A-Z0-9_]*)\b/g)) {
      const value = consts.get(m[1] as string);
      if (value) out.add(value);
    }
  }
  return out;
}
