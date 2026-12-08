/**
 * MCP tool names: `<resource>_<operation>` (`database_rotate_password`, `database_list`), with the
 * resource segment from `defineResource({ mcp: { name } })` when set and the server's
 * `toolNamePrefix` in front. An explicit per-tool `mcp.name` is the whole name: no prefix, no
 * resource. Every name is checked against the MCP charset at tool build.
 */

import { bootError } from "../../utils/bootError.js";

/** The MCP spec's tool-name charset and length. */
const TOOL_NAME = /^[A-Za-z0-9_.-]{1,128}$/;

export interface ToolNameParts {
  /** The resource segment: `mcp.name` on the resource, else its `name`. */
  readonly resource: string;
  /** `list`, `get`, an action or route operation name, `aggregation_<name>`. */
  readonly operation: string;
  readonly prefix?: string;
  /** A per-tool `mcp.name` (action, route, aggregation) or a CRUD `names[op]` override. */
  readonly override?: string;
}

export function mcpToolName({ resource, operation, prefix, override }: ToolNameParts): string {
  const name = override ?? `${prefix ? `${prefix}_` : ""}${resource}_${operation}`;
  if (!TOOL_NAME.test(name)) {
    throw bootError({
      code: "mcp-invalid-tool-name",
      message: `[Arc/MCP] tool name '${name}' (resource '${resource}', operation '${operation}') is not a valid MCP tool name`,
      fix: "use 1-128 of A-Z a-z 0-9 _ . -; set `mcp.name` to name the tool yourself",
    });
  }
  return name;
}

/** The resource segment of a resource's tool names. */
export function toolResourceSegment(resource: { name: string; mcpName?: string }): string {
  return resource.mcpName ?? resource.name;
}
