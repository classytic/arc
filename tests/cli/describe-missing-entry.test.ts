import { afterEach, expect, it, describe as suite, vi } from "vitest";
import { describe } from "../../src/cli/commands/describe.js";

suite("arc describe with no entry file", () => {
  afterEach(() => {
    process.exitCode = undefined;
    vi.restoreAllMocks();
  });

  it("prints usage to stderr and exits non-zero: an agent must not read silence as zero resources", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    await describe([]);
    expect(process.exitCode).toBe(1);
    expect(log).not.toHaveBeenCalled();
    expect(err.mock.calls.flat().join("\n")).toContain("Usage: arc describe <entry-file>");
  });
});
