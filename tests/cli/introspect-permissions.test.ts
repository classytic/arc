import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { introspect } from "../../src/cli/commands/introspect.js";

describe("CLI introspect permission rendering", () => {
  it("renders function permissions without crashing", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "arc-introspect-"));
    const entryPath = join(tempDir, "resource.mjs");

    await writeFile(
      entryPath,
      [
        "function allowList() { return true; }",
        "function requireAdmin() { return false; }",
        "export const productResource = {",
        "  name: 'product',",
        "  displayName: 'Products',",
        "  tag: 'Products',",
        "  prefix: '/products',",
        "  permissions: { list: allowList, create: requireAdmin },",
        "  _appliedPresets: [],",
        "  routes: [],",
        "  events: {},",
        "  disableDefaultRoutes: false,",
        "  _registryMeta: {},",
        "  toPlugin() { return async function plugin() {}; },",
        "};",
      ].join("\n"),
      "utf8",
    );

    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      await introspect([entryPath]);

      const output = logSpy.mock.calls.map((call) => call.join(" ")).join("\n");
      // `introspect` is `describe --text`: one line per operation with its gate and transports.
      expect(output).toContain("1. product (/products)");
      expect(output).toMatch(/list\s+GET \/products\s+custom \[http/);
      expect(output).toMatch(/create\s+POST \/products\s+custom \[http/);
      expect(errorSpy).not.toHaveBeenCalled();
    } finally {
      logSpy.mockRestore();
      errorSpy.mockRestore();
      await rm(tempDir, { recursive: true, force: true });
    }
  });
});
