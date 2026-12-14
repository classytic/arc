/**
 * Resolve `catalog:` / `catalog:<name>` ranges in package.json to the version
 * pnpm-workspace.yaml states, so release gates compare real floors.
 *
 * Zero deps: reads only the two-level `catalog:` / `catalogs:` blocks. An entry
 * it cannot resolve THROWS — a gate that skips it would pass without checking.
 */

import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const unquote = (s) => s.replace(/^(['"])(.*)\1$/, "$2");

function readCatalogs() {
  const catalogs = { default: {} };
  let block = null;
  let name = null;
  const file = resolve(process.cwd(), "pnpm-workspace.yaml");
  for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
    if (!line.trim() || line.trim().startsWith("#")) continue;
    const indent = line.length - line.trimStart().length;
    if (indent === 0) {
      block = line.startsWith("catalogs:") ? "named" : line.startsWith("catalog:") ? "default" : null;
      name = block === "default" ? "default" : null;
      continue;
    }
    if (!block) continue;
    const [, key, value] = /^\s*('[^']*'|"[^"]*"|[^:]+):\s*(.*)$/.exec(line) ?? [];
    if (!key) continue;
    if (block === "named" && indent === 2) {
      name = unquote(key);
      catalogs[name] = {};
    } else if (name) {
      catalogs[name][unquote(key)] = unquote(value.trim());
    }
  }
  return catalogs;
}

/** A dependency map with every `catalog:` range replaced by its version. */
export function resolveCatalog(deps = {}) {
  let catalogs;
  return Object.fromEntries(
    Object.entries(deps).map(([pkg, range]) => {
      if (!range.startsWith("catalog:")) return [pkg, range];
      catalogs ??= readCatalogs();
      const name = range.slice("catalog:".length) || "default";
      const version = catalogs[name]?.[pkg];
      if (!version) throw new Error(`${pkg}: '${range}' is not in pnpm-workspace.yaml`);
      return [pkg, version];
    }),
  );
}
