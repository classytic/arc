/**
 * @classytic/arc — MCP Tool Guards
 *
 * Reusable permission helpers for custom MCP tools.
 * Same patterns as Arc's REST permission helpers, adapted for ToolContext.
 *
 * Two ways to use:
 *
 * 1. **Guard wrapper** — wraps a tool handler, rejects before execution:
 *    ```ts
 *    defineTool('admin_action', {
 *      description: 'Admin only',
 *      handler: guard(requireRole('admin'), async (input, ctx) => { ... }),
 *    });
 *    ```
 *
 * 2. **Inline check** — call inside handler for conditional logic:
 *    ```ts
 *    handler: async (input, ctx) => {
 *      if (!isAuthenticated(ctx)) return denied('Login required', 'arc.unauthorized');
 *      if (!hasOrg(ctx)) return denied('Org context required', 'arc.org.selection_required');
 *      // ...
 *    },
 *    ```
 */

import { toCallToolError } from "./tool-helpers.js";
import type { CallToolResult, McpAuthResult, ToolContext } from "./types.js";

// ============================================================================
// Check Functions — use inline in handlers
// ============================================================================

/** Check if the tool context has an authenticated user (not anonymous/null) */
export function isAuthenticated(ctx: ToolContext): boolean {
  return !!ctx.session && ctx.session.userId !== "anonymous";
}

/** Check if the tool context has an organization scope */
export function hasOrg(ctx: ToolContext): boolean {
  return !!ctx.session?.organizationId;
}

/** Check if the tool context matches a specific org */
export function isOrg(ctx: ToolContext, orgId: string): boolean {
  return ctx.session?.organizationId === orgId;
}

/** Get the current user ID from context (undefined if anonymous/null) */
export function getUserId(ctx: ToolContext): string | undefined {
  const id = ctx.session?.userId;
  return id && id !== "anonymous" ? id : undefined;
}

/** Get the current org ID from context */
export function getOrgId(ctx: ToolContext): string | undefined {
  return ctx.session?.organizationId;
}

// ============================================================================
// Denied Response Helper
// ============================================================================

/** The wire codes a tool refusal may carry; `arc.unauthorized` means "sign in", the rest "not you". */
export type McpRefusalCode =
  | "arc.unauthorized"
  | "arc.forbidden"
  | "arc.org.selection_required"
  | "arc.org.access_denied";

/** A coded refusal: what a guard returns to stop a tool. */
export interface McpRefusal {
  code: McpRefusalCode;
  message: string;
}

/**
 * A refusal as an `isError` result carrying the `ErrorContract` in `structuredContent`,
 * so an agent branches on `code`, not on prose. Defaults to `arc.forbidden`.
 */
export function denied(reason: string, code: McpRefusalCode = "arc.forbidden"): CallToolResult {
  return toCallToolError({
    code,
    message: reason,
    status: code === "arc.unauthorized" ? 401 : 403,
  });
}

// ============================================================================
// Guard Factories — wrap handlers with pre-checks
// ============================================================================

/** A guard passes with `null`; a string refuses as `arc.forbidden`, a {@link McpRefusal} with its own code. */
export type McpGuard = (
  ctx: ToolContext,
) => McpRefusal | string | null | Promise<McpRefusal | string | null>;

/**
 * Wrap a tool handler with one or more guards.
 * If any guard returns a string, the tool returns an error with that message.
 *
 * @example
 * ```ts
 * defineTool('delete_all', {
 *   description: 'Delete everything',
 *   handler: guard(requireAuth, requireOrg, async (input, ctx) => {
 *     // only runs if authenticated + has org
 *   }),
 * });
 * ```
 */
export function guard(
  ...args: [
    ...McpGuard[],
    (input: Record<string, unknown>, ctx: ToolContext) => Promise<CallToolResult>,
  ]
): (input: Record<string, unknown>, ctx: ToolContext) => Promise<CallToolResult> {
  const handler = args.pop() as (
    input: Record<string, unknown>,
    ctx: ToolContext,
  ) => Promise<CallToolResult>;
  const guards = args as McpGuard[];

  return async (input, ctx) => {
    for (const g of guards) {
      const err = await g(ctx);
      if (typeof err === "string") return denied(err);
      if (err) return denied(err.message, err.code);
    }
    return handler(input, ctx);
  };
}

// ============================================================================
// Built-in Guards
// ============================================================================

const AUTH_REQUIRED: McpRefusal = { code: "arc.unauthorized", message: "Authentication required" };

/** Require authenticated user (not anonymous) */
export const requireAuth: McpGuard = (ctx) => (isAuthenticated(ctx) ? null : AUTH_REQUIRED);

/** Require organization context */
export const requireOrg: McpGuard = (ctx) =>
  hasOrg(ctx)
    ? null
    : { code: "arc.org.selection_required", message: "Organization context required" };

/** Require specific user role (checks session metadata if available) */
export function requireRole(...roles: string[]): McpGuard {
  return (ctx) => {
    if (!isAuthenticated(ctx)) return AUTH_REQUIRED;
    // Role info comes from the auth resolver — check session for role data
    const session = ctx.session as McpAuthResult & { roles?: string[] };
    const userRoles = session?.roles ?? [];
    const hasRole = roles.some((r) => userRoles.includes(r));
    return hasRole
      ? null
      : { code: "arc.forbidden", message: `Required role: ${roles.join(" or ")}` };
  };
}

/** Require specific organization */
export function requireOrgId(orgId: string): McpGuard {
  return (ctx) =>
    isOrg(ctx, orgId)
      ? null
      : { code: "arc.org.access_denied", message: `Access restricted to organization ${orgId}` };
}

/**
 * Custom guard from a predicate function.
 *
 * @example
 * ```ts
 * const businessHoursOnly = customGuard(
 *   (ctx) => new Date().getHours() >= 9 && new Date().getHours() < 17,
 *   'This tool is only available during business hours (9-5)',
 * );
 * ```
 */
export function customGuard(
  check: (ctx: ToolContext) => boolean | Promise<boolean>,
  errorMessage: string,
): McpGuard {
  return async (ctx) => {
    const allowed = await check(ctx);
    return allowed ? null : errorMessage;
  };
}
