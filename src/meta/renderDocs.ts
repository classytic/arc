/**
 * Markdown renderings of the meta tables, written into `dist/agent-docs/` at build time
 * (`scripts/build-agent-docs.mjs`). Pure: no fs.
 */

import { ARC_DEPRECATIONS, ARC_REMOVALS, type ArcDeprecation } from "./apiChanges.js";
import { ARC_ERROR_CATALOG, type ArcErrorKind, errorDocAnchor } from "./errorCatalog.js";

const KIND_TITLES: Record<ArcErrorKind, string> = {
  wire: "Wire codes (`ErrorContract.code`)",
  detail: "Field detail codes (`details[].code`)",
  internal: "In-process codes (`Error.code`, never on the wire)",
  boot: "Boot errors (`ArcBootError`, thrown before the app serves)",
  diagnostic: "Resource diagnostics (fatal in strict mode, else logged at first mount)",
};

/** `errors.md`: one section per kind, one anchored entry per code. */
export function renderErrorReference(): string {
  const lines = [
    "# arc error codes",
    "",
    "Match on `code`, never on `message`. A boot error prints `fix:` and a link to its anchor here.",
    "",
  ];
  for (const kind of Object.keys(KIND_TITLES) as ArcErrorKind[]) {
    lines.push(`## ${KIND_TITLES[kind]}`, "");
    for (const [code, entry] of Object.entries(ARC_ERROR_CATALOG).sort(([a], [b]) =>
      a.localeCompare(b),
    )) {
      if (entry.kind !== kind) continue;
      const status = entry.status ? ` (HTTP ${entry.status})` : "";
      lines.push(`<a id="${errorDocAnchor(code)}"></a>`, `### \`${code}\`${status}`, "");
      lines.push(`When: ${entry.when}`, "", `Fix: ${entry.fix}`, "");
    }
  }
  return lines.join("\n");
}

/** `deprecations.json`: the two tables, as published. */
export function renderApiChanges(): string {
  return `${JSON.stringify({ deprecations: ARC_DEPRECATIONS, removals: ARC_REMOVALS }, null, 2)}\n`;
}

/** `removed.md`: removals as a table, for humans and agents reading the docs folder. */
export function renderRemovals(): string {
  const rows = ARC_REMOVALS.map(
    (r) => `| \`${r.key}\` | ${r.scope} | ${r.removedIn} | ${r.replacement} |`,
  );
  const deps = (ARC_DEPRECATIONS as readonly ArcDeprecation[]).map(
    (d) => `| \`${d.key}\`${d.form ? ` (${d.form} form)` : ""} | ${d.scope} | ${d.replacement} |`,
  );
  return [
    "# Removed and deprecated spellings",
    "",
    "A removed key in a resource, route or action config fails `defineResource()` with `config-removed-key`.",
    "",
    "| Removed | Scope | In | Use |",
    "|---|---|---|---|",
    ...rows,
    "",
    "## Deprecated (warns once per process)",
    "",
    "| Deprecated | Scope | Use |",
    "|---|---|---|",
    ...deps,
    "",
  ].join("\n");
}
