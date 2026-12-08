/**
 * @classytic/arc/mcp — MCP Integration
 *
 * Arc helpers for building MCP servers — from zero-config auto-generation
 * to fully custom tool definitions.
 *
 * Two levels:
 * - Level 1: `mcpPlugin`        → Auto-generate tools from defineResource()
 * - Level 2: `createMcpServer`  → Declarative tool/resource/prompt config
 *
 * `mcpPlugin` serves MCP 2026-07-28 and the 2025 revisions on one endpoint.
 *
 * Peer dependencies (optional, loaded only when this module is imported):
 *   @modelcontextprotocol/server  (McpServer, createMcpHandler)
 *   @modelcontextprotocol/node    (toNodeHandler)
 *   @modelcontextprotocol/client  (only for `@classytic/arc/mcp/testing`)
 *   Floors and their reasons: wiki/peer-deps.md.
 *   zod (any version already in your project)
 *
 * @example
 * ```typescript
 * // Level 1 — zero-config
 * import { mcpPlugin } from '@classytic/arc/mcp';
 * await app.register(mcpPlugin, { resources, auth: false });
 *
 * // Level 2 — custom tools
 * import { createMcpServer, defineTool } from '@classytic/arc/mcp';
 * import { z } from 'zod';
 *
 * const server = await createMcpServer({
 *   name: 'my-api',
 *   tools: [
 *     defineTool('ping', {
 *       description: 'Ping',
 *       handler: async () => ({ content: [{ type: 'text', text: 'pong' }] }),
 *     }),
 *   ],
 * });
 * ```
 */

// AI SDK bridge — expose AI SDK tool builders as MCP tools
export {
  type BuildMcpToolsFromBridgesOptions,
  bridgeToMcp,
  buildMcpToolsFromBridges,
  type McpBridge,
} from "./aiSdkBridge.js";
// Arc identity on the MCP SDK's `AuthInfo` — for an MCP handler mounted beside
// arc's (`serveAsMcp` from @classytic/arc-ai): `toSdkAuthInfo` to hand arc's
// resolved caller in, `fromSdkAuthInfo` to read it back inside a tool.
export { fromSdkAuthInfo, toSdkAuthInfo } from "./authBridge.js";
// Better Auth API-key → MCP resolver
export {
  type CreateMcpAuthFromBetterAuthApiKeyOptions,
  createMcpAuthFromBetterAuthApiKey,
} from "./betterAuthApiKey.js";
export type { McpContextExtras } from "./buildRequestContext.js";
// Factory (Level 2) + collision resolution
export {
  type AuthRef,
  createMcpServer,
  type McpServerInstance,
  resolveToolCollisions,
} from "./createMcpServer.js";
// CRUD description helpers — public surface for function-form description
// overrides (`descriptions: { list: (meta) => ... }`).
export {
  defaultCrudDescription,
  resolveCrudDescription,
} from "./crud-tools.js";
export { type DefinePromptConfig, definePrompt } from "./definePrompt.js";
// Builders — user-facing API for custom tools/prompts
export { type DefineToolConfig, defineTool } from "./defineTool.js";
// Utilities
export {
  type FieldRuleEntry,
  type FieldRulesToZodOptions,
  fieldRulesToZod,
} from "./fieldRulesToZod.js";
// Guards — permission helpers for custom MCP tools
export {
  customGuard,
  denied,
  getOrgId,
  getUserId,
  guard,
  hasOrg,
  isAuthenticated,
  isOrg,
  type McpGuard,
  type McpRefusal,
  type McpRefusalCode,
  requireAuth,
  requireOrg,
  requireOrgId,
  requireRole,
} from "./guards.js";
// Non-HTTP controller invocation — one pipeline for MCP tools, jobs and workflow steps.
export {
  buildRequestContext,
  type InvokeControllerOptions,
  invokeController,
  type McpOperation,
  mcpHandlerAdapter,
} from "./invokeController.js";
// Plugin (Level 1)
export {
  createMcpExecutionWiring,
  filterResourcesForMcp,
  type McpAppExecutionWiring,
  mcpPlugin,
} from "./mcpPlugin.js";
export {
  type DispatchOptions,
  dispatchRealtimeToolCall,
  type RealtimeToolCall,
  type RealtimeToolResponse,
} from "./realtimeBridge.js";
export { type ResourceToToolsConfig, resourceToTools } from "./resourceToTools.js";
export { toolInputShape } from "./route-input-schema.js";
export type { McpCallable } from "./schemaResources.js";
// Error/success helpers — re-exported so custom tools can produce the
// canonical CallToolResult shape without depending on an internal subpath.
export {
  permissionDeniedResult,
  toCallToolError,
  toCallToolResult,
  toCallToolSuccess,
} from "./tool-helpers.js";

// Types
export type {
  BetterAuthHandler,
  CallToolResult,
  CreateMcpServerConfig,
  CrudDescriptionMeta,
  CrudDescriptionOverride,
  CrudOperation,
  McpAuthResolver,
  McpAuthResult,
  McpPluginOptions,
  McpResourceConfig,
  McpToolLogger,
  PromptDefinition,
  PromptResult,
  ToolAnnotations,
  ToolContext,
  ToolDefinition,
  ToolInputSchema,
} from "./types.js";
