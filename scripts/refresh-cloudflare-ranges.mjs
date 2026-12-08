#!/usr/bin/env node
/**
 * Refresh `src/scope/cloudflareRanges.ts` from Cloudflare's published lists. Run by hand before a
 * release; arc never fetches at boot. Refuses to write a list that is empty or not all CIDRs.
 *
 *   node scripts/refresh-cloudflare-ranges.mjs          # rewrite the file
 *   node scripts/refresh-cloudflare-ranges.mjs --check  # exit 1 when the shipped list is stale
 */
import { readFileSync, writeFileSync } from "node:fs";
import { isIP } from "node:net";

const FILE = new URL("../src/scope/cloudflareRanges.ts", import.meta.url);
const SOURCES = {
  CLOUDFLARE_IPV4_RANGES: ["https://www.cloudflare.com/ips-v4", 4],
  CLOUDFLARE_IPV6_RANGES: ["https://www.cloudflare.com/ips-v6", 6],
};

async function fetchRanges(url, family) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  const ranges = (await res.text())
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const bad = ranges.filter((r) => {
    const [base, prefix] = r.split("/");
    return isIP(base) !== family || !/^\d+$/.test(prefix ?? "");
  });
  if (ranges.length === 0 || bad.length) throw new Error(`${url}: not a CIDR list (${bad.join(", ") || "empty"})`);
  return ranges;
}

let source = readFileSync(FILE, "utf8");
let changed = false;
for (const [name, [url, family]] of Object.entries(SOURCES)) {
  const ranges = await fetchRanges(url, family);
  const head = `export const ${name}: readonly string[] = [`;
  const start = source.indexOf(head);
  const end = start < 0 ? -1 : source.indexOf("];", start);
  if (start < 0 || end < 0) throw new Error(`${name} not found in ${FILE.pathname}`);
  const body = `\n${ranges.map((r) => `  "${r}",`).join("\n")}\n`;
  const next = source.slice(0, start + head.length) + body + source.slice(end);
  if (next !== source) changed = true;
  source = next;
}
if (process.argv.includes("--check")) {
  console.log(changed ? "cloudflareRanges.ts is stale: run without --check" : "cloudflareRanges.ts is current");
  process.exit(changed ? 1 : 0);
}
if (changed) writeFileSync(FILE, source);
console.log(changed ? "cloudflareRanges.ts updated" : "cloudflareRanges.ts already current");
