import type { McpPluginOptions } from "@classytic/arc/mcp";
import { resources } from "./resources.ts";

/** The MCP endpoint the AI assistant connects to (`/mcp`). */
export const mcpOptions: McpPluginOptions = {
  resources,
  auth: false,
  expose: ["document"],
};
