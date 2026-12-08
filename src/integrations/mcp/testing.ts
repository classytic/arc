/**
 * @classytic/arc/mcp/testing — MCP Test Utilities
 *
 * Helpers for testing MCP tool integration without raw JSON-RPC parsing.
 *
 * The client speaks MCP 2026-07-28 to the SDK's `createMcpHandler` — the entry
 * `mcpPlugin` deploys — through the handler's in-process
 * `fetch`: no port, no socket. For tests about the plugin's own HTTP leg
 * (auth, 401s, 405s, Host checks), register `mcpPlugin` and use `app.inject()`.
 *
 * @example
 * ```typescript
 * import { createTestMcpClient } from '@classytic/arc/mcp/testing';
 *
 * const client = await createTestMcpClient({
 *   pluginOptions: { resources: [productResource] },
 *   auth: { userId: 'test-user', organizationId: 'org-1' },
 * });
 *
 * const tools = await client.listTools();
 * const result = await client.callTool('product_list', { limit: 5 });
 * await client.close();
 * ```
 */

import type { Client } from "@modelcontextprotocol/client";
import { createMcpServer, type McpServerInstance } from "./createMcpServer.js";
import { filterResourcesForMcp, MCP_PROTOCOL_VERSION } from "./mcpPlugin.js";
import { resourceToTools } from "./resourceToTools.js";
import { toolsListedFor } from "./schemaResources.js";
import type { McpAuthResult, McpPluginOptions, ToolDefinition } from "./types.js";

// ============================================================================
// Connection — the ONE place a test client is wired to a server
// ============================================================================

/** An MCP client bound to a server, plus its teardown. */
export interface ConnectedMcpTestClient {
  /** The connected SDK client — full `listTools` / `callTool` / `listPrompts` surface. */
  client: Client;
  /** Closes the client, then the handler. Always await it. */
  close: () => Promise<void>;
}

/** A server, or the per-request factory `createMcpHandler` calls. */
export type McpTestServerSource =
  | McpServerInstance
  | (() => McpServerInstance | Promise<McpServerInstance>);

/**
 * Connect a 2026-07-28 client to a server through `createMcpHandler`, in process.
 *
 * Pass a factory to get the production model (a fresh server per request); a
 * built server is served to every request of this one client.
 */
export async function connectMcpTestClient(
  source: McpTestServerSource,
): Promise<ConnectedMcpTestClient> {
  const { Client, StreamableHTTPClientTransport } = await import("@modelcontextprotocol/client");
  const { createMcpHandler } = await import("@modelcontextprotocol/server");

  const factory = typeof source === "function" ? source : () => source;
  const handler = createMcpHandler(factory, { legacy: "stateless" });
  const transport = new StreamableHTTPClientTransport(new URL("http://arc-mcp.test/mcp"), {
    fetch: (url, init) => handler.fetch(new Request(url, init)),
  });
  const client = new Client(
    { name: "test-client", version: "1.0" },
    { versionNegotiation: { mode: { pin: MCP_PROTOCOL_VERSION } } },
  );
  try {
    await client.connect(transport);
  } catch (err) {
    await handler.close();
    throw err;
  }
  return {
    client,
    async close() {
      await client.close();
      await handler.close();
    },
  };
}

// ============================================================================
// Types
// ============================================================================

export interface TestMcpClientOptions {
  /** MCP plugin options (resources, overrides, etc.) — same as mcpPlugin config */
  pluginOptions?: Pick<
    McpPluginOptions,
    | "resources"
    | "overrides"
    | "expose"
    | "exclude"
    | "toolNamePrefix"
    | "extraTools"
    | "extraPrompts"
    | "instructions"
  >;
  /** Auth identity for the test session */
  auth?: McpAuthResult | null;
  /** Server name (default: 'test-mcp') */
  serverName?: string;
}

export interface TestMcpClient {
  /** List all registered tools */
  listTools(): Promise<Array<{ name: string; description?: string }>>;
  /** Call a tool by name */
  callTool(
    name: string,
    args?: Record<string, unknown>,
  ): Promise<{
    content: Array<{ type: string; text: string }>;
    structuredContent?: unknown;
    isError?: boolean;
  }>;
  /** Disconnect and clean up */
  close(): Promise<void>;
}

// ============================================================================
// Main
// ============================================================================

/**
 * Create a 2026-07-28 MCP test client connected, in memory, to an Arc MCP
 * server built from resources. No Fastify app needed; for plugin-level
 * behaviour use `app.inject()`.
 *
 * @example
 * ```typescript
 * const client = await createTestMcpClient({
 *   pluginOptions: { resources: [productResource], extraTools: [myTool] },
 *   auth: { userId: 'test-user', organizationId: 'org-1' },
 * });
 *
 * const tools = await client.listTools();
 * expect(tools.map(t => t.name)).toContain('product_list');
 *
 * const result = await client.callTool('product_list', { limit: 5 });
 * expect(result.isError).toBeFalsy();
 *
 * await client.close();
 * ```
 */
export async function createTestMcpClient(
  options: TestMcpClientOptions = {},
): Promise<TestMcpClient> {
  const pluginOpts: NonNullable<TestMcpClientOptions["pluginOptions"]> = {
    resources: [],
    ...options.pluginOptions,
  };
  // `auth: null` is the documented ANONYMOUS session and must survive: `??`
  // coalesces null as well as undefined, so it silently upgraded every
  // "anonymous is rejected" test into an authenticated `test-user` call —
  // the test passed while proving the opposite of its name. Only an ABSENT
  // `auth` takes the default.
  const auth = options.auth === undefined ? { userId: "test-user" } : options.auth;
  const serverName = options.serverName ?? "test-mcp";

  // Build tools from resources — share `filterResourcesForMcp` with the
  // Fastify plugin so the same `expose` / `exclude` precedence
  // applies (including the throw on conflicting combinations).
  const overrides = pluginOpts.overrides ?? {};
  const enabledResources = filterResourcesForMcp(pluginOpts.resources ?? [], {
    expose: pluginOpts.expose,
    exclude: pluginOpts.exclude,
  });

  const tools: ToolDefinition[] = enabledResources.flatMap((r) => {
    const resOverrides = overrides[r.name] ?? {};
    return resourceToTools(r, {
      ...resOverrides,
      toolNamePrefix: resOverrides.toolNamePrefix ?? pluginOpts.toolNamePrefix,
    });
  });
  if (pluginOpts.extraTools) tools.push(...pluginOpts.extraTools);

  // A fresh server per request, as `mcpPlugin` serves.
  const authRef = { current: auth };
  const { client, close } = await connectMcpTestClient(() =>
    createMcpServer(
      {
        name: serverName,
        version: "1.0.0",
        instructions: pluginOpts.instructions,
        tools: toolsListedFor(tools, enabledResources, authRef.current),
        prompts: pluginOpts.extraPrompts,
      },
      authRef,
    ),
  );

  return {
    async listTools() {
      const result = await client.listTools();
      return result.tools.map((t: { name: string; description?: string }) => ({
        name: t.name,
        description: t.description,
      }));
    },

    async callTool(name: string, args?: Record<string, unknown>) {
      const result = await client.callTool({ name, arguments: args ?? {} });
      return result as {
        content: Array<{ type: string; text: string }>;
        structuredContent?: unknown;
        isError?: boolean;
      };
    },

    close,
  };
}
