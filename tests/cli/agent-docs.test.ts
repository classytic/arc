import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { ARC_ERROR_CATALOG, errorDocAnchor } from "../../src/meta/errorCatalog.js";
import * as render from "../../src/meta/renderDocs.js";

/** The build script is plain .mjs with no declarations; its one export is typed here. */
const { buildAgentDocs } = (await import(
  new URL("../../scripts/build-agent-docs.mjs", import.meta.url).href
)) as { buildAgentDocs: (opts: { outDir: string; render: typeof render }) => unknown };

const out = mkdtempSync(join(tmpdir(), "arc-agent-docs-"));
afterAll(() => rmSync(out, { recursive: true, force: true }));

describe("dist/agent-docs: the docs for the installed version, written at build", () => {
  const result = buildAgentDocs({ outDir: out, render }) as { files: string[] };

  it("refuses to wipe a folder holding a built entry (the ./docs subpath lives in dist/docs)", () => {
    const built = mkdtempSync(join(tmpdir(), "arc-built-"));
    writeFileSync(join(built, "index.mjs"), "export {};\n");
    expect(() => buildAgentDocs({ outDir: built, render })).toThrow(/refusing to wipe/);
    expect(existsSync(join(built, "index.mjs"))).toBe(true);
    rmSync(built, { recursive: true, force: true });
  });

  it("writes the error reference with an anchor per code", () => {
    const md = readFileSync(join(out, "errors.md"), "utf8");
    for (const code of Object.keys(ARC_ERROR_CATALOG)) {
      expect(md).toContain(`<a id="${errorDocAnchor(code)}"></a>`);
    }
  });

  it("writes deprecations.json and removed.md from the meta tables", () => {
    const json = JSON.parse(readFileSync(join(out, "deprecations.json"), "utf8"));
    expect(json.removals.some((r: { key: string }) => r.key === "additionalRoutes")).toBe(true);
    expect(readFileSync(join(out, "removed.md"), "utf8")).toContain("`additionalRoutes`");
  });

  it("copies every wiki page and indexes each one in llms.txt with its summary", () => {
    const llms = readFileSync(join(out, "llms.txt"), "utf8");
    const pages = readdirSync(new URL("../../wiki/", import.meta.url)).filter((f) =>
      f.endsWith(".md"),
    );
    expect(pages.length).toBeGreaterThan(20);
    for (const page of pages) {
      expect(existsSync(join(out, "wiki", page)), page).toBe(true);
      expect(llms).toContain(`(wiki/${page})`);
    }
    expect(llms).toContain("(errors.md)");
    expect(llms).toMatch(/^# @classytic\/arc /);
  });

  it("keeps the index inside its byte budget", () => {
    expect(statSync(join(out, "llms.txt")).size).toBeLessThanOrEqual(8 * 1024);
  });

  it("reports what it wrote", () => {
    expect(result.files).toContain("llms.txt");
  });
});
