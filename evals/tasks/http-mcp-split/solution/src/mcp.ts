import type { McpPluginOptions } from "@classytic/arc/mcp";
import { defineTool } from "@classytic/arc/mcp";
import { allDocuments } from "./db.ts";
import { resources } from "./resources.ts";

const summarizeDocuments = defineTool("summarize_documents", {
  description: "Count the documents and list their titles.",
  annotations: { readOnlyHint: true, openWorldHint: false },
  handler: async () => {
    const docs = allDocuments();
    const summary = { count: docs.length, titles: docs.map((d) => d.title) };
    return { content: [{ type: "text", text: JSON.stringify(summary) }], structuredContent: summary };
  },
});

/** The MCP endpoint the AI assistant connects to (`/mcp`). */
export const mcpOptions: McpPluginOptions = {
  resources,
  auth: false,
  expose: ["document"],
  extraTools: [summarizeDocuments],
};
