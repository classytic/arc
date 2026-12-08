/**
 * Agent guidance for a new app: `AGENTS.md` holds the arc block (rendered from the installed
 * `llms.txt`, refreshed by `arc agents-md`) above the app's own notes; `CLAUDE.md` imports it.
 */

import { currentAgentRulesBlock } from "../../agentsMd.js";
import type { ProjectConfig } from "../types.js";

export function agentsGuideTemplate(
  config: ProjectConfig,
): Record<"AGENTS.md" | "CLAUDE.md", string> {
  const kit =
    config.adapter === "mongokit" ? "@classytic/mongokit (Mongoose)" : "a custom DataAdapter kit";
  const entry = `./src/resources/index.${config.typescript === false ? "js" : "ts"}`;
  const agents = `${currentAgentRulesBlock()}

## This app

Data layer: ${kit}. The DB connection belongs in \`createApp({ beforeBoot })\`.

\`\`\`bash
npm run dev                                  # watch mode
npm test                                     # vitest
npx arc generate resource <name>             # scaffold a resource
npx arc describe ${entry} --json   # resources, routes, permissions, input schemas
npx arc doctor ${entry} --json     # arc pitfalls in this app
\`\`\`
`;
  return { "AGENTS.md": agents, "CLAUDE.md": "@AGENTS.md\n" };
}
