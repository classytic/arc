import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  AGENT_RULES_BEGIN,
  AGENT_RULES_END,
  agentsMd,
  currentAgentRulesBlock,
  renderAgentRulesBlock,
  upsertAgentRules,
} from "../../src/cli/commands/agentsMd.js";
import { agentsGuideTemplate } from "../../src/cli/commands/init/templates/agents.js";

const llms = readFileSync(new URL("../../llms.txt", import.meta.url), "utf8");

describe("the arc block in an app's AGENTS.md", () => {
  it("is rendered from llms.txt: every capability row survives", () => {
    const block = renderAgentRulesBlock(llms);
    expect(block.startsWith(AGENT_RULES_BEGIN)).toBe(true);
    expect(block.endsWith(AGENT_RULES_END)).toBe(true);
    const rows = llms.split(/\r?\n/).filter((l) => l.startsWith("| ") && !l.startsWith("| Need"));
    expect(rows.length).toBeGreaterThan(10);
    for (const row of rows) expect(block).toContain(row);
    expect(block).toContain("dist/agent-docs/llms.txt");
  });

  it("replaces only the managed block and is byte-stable on a second run", () => {
    const stale = `# My app\n\nOwn notes.\n\n${AGENT_RULES_BEGIN}\nold rules\n${AGENT_RULES_END}\n\nMore own notes.\n`;
    const once = upsertAgentRules(stale, currentAgentRulesBlock());
    expect(once).toContain("Own notes.");
    expect(once).toContain("More own notes.");
    expect(once).not.toContain("old rules");
    expect(upsertAgentRules(once, currentAgentRulesBlock())).toBe(once);
  });

  it("arc init writes AGENTS.md around the current block, and CLAUDE.md imports it", () => {
    const files = agentsGuideTemplate({ adapter: "mongokit" } as never);
    expect(files["AGENTS.md"]).toContain(currentAgentRulesBlock());
    expect(files["CLAUDE.md"]).toBe("@AGENTS.md\n");
    expect(files["AGENTS.md"]).toMatch(/npx arc describe \S+ --json/);
  });
});

describe("arc agents-md", () => {
  const dir = mkdtempSync(join(tmpdir(), "arc-agents-md-"));
  afterEach(() => {
    process.exitCode = undefined;
  });

  it("--check fails on a stale block, the command fixes it, then --check passes", async () => {
    const file = join(dir, "AGENTS.md");
    writeFileSync(file, `${AGENT_RULES_BEGIN}\nold\n${AGENT_RULES_END}\n`);
    await agentsMd([file, "--check"]);
    expect(process.exitCode).toBe(1);
    process.exitCode = undefined;
    await agentsMd([file]);
    expect(readFileSync(file, "utf8")).toContain(currentAgentRulesBlock());
    await agentsMd([file, "--check"]);
    expect(process.exitCode).toBeUndefined();
    rmSync(dir, { recursive: true, force: true });
  });
});
