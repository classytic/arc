/**
 * Permission System — clean, function-based, composable.
 *
 * Every permission check is a `PermissionCheck` function returning
 * a `boolean` or an `AuthorizationDecision`. Compose with `allOf`, `anyOf`, `not`,
 * `when`, `denyAll`. No inheritance, no classes, no global state.
 *
 * ## File map
 * - `./core.ts`     — universal primitives (allowPublic, requireAuth,
 *                     requireRoles, requireOwnership, allOf/anyOf/not/when/denyAll)
 * - `./scope.ts`    — scope-bound checks (org/service/team/scope-context)
 * - `./dynamic.ts`  — role × resource × action matrices (static + dynamic)
 * - `./fields.ts`   — field-level permissions
 * - `./presets.ts`  — common patterns in one call (publicRead, adminOnly, …)
 * - `./roleHierarchy.ts` — role inheritance graphs
 *
 * @example
 * ```typescript
 * import { allowPublic, requireAuth, requireRoles, requireOwnership, anyOf } from '@classytic/arc/permissions';
 *
 * defineResource({
 *   permissions: {
 *     list: allowPublic(),
 *     get: allowPublic(),
 *     create: requireAuth(),
 *     update: anyOf(requireRoles(['admin']), requireOwnership('userId')),
 *     delete: requireRoles(['admin']),
 *   }
 * });
 * ```
 */

// ──────────────────────────────────────────────────────────────────────
// Agent-auth — DPoP + capability mandates (AP2 / x402 / MCP authorization)
// ──────────────────────────────────────────────────────────────────────
export type { RequireAgentScopeOptions, RequireMandateOptions } from "./agent.js";
export { requireAgentScope, requireDPoP, requireMandate } from "./agent.js";
// ──────────────────────────────────────────────────────────────────────
// Framework-internal primitives
// Exported because the package has `sideEffects: false`, so ESM
// tree-shaking eliminates unused re-exports for end users. Internal call
// sites (createCrudRouter, createActionRouter, MCP resourceToTools)
// import these directly from "./authorizationDecision.js".
// ──────────────────────────────────────────────────────────────────────
export {
  applyAuthorizationDecision,
  evaluatePermissionDecision,
  normalizeToDecision,
  type PermissionCheckReturn,
} from "./authorizationDecision.js";
export { scopeOf } from "./context.js";
// ──────────────────────────────────────────────────────────────────────
// Core primitives — auth/role/ownership + combinators
// ──────────────────────────────────────────────────────────────────────
export {
  type AllowPublicOptions,
  allOf,
  allow,
  allowPublic,
  anyOf,
  deny,
  denyAll,
  not,
  type PublicPolicy,
  requireAuth,
  requireOwnership,
  requirePlatformRole,
  requireRoles,
  roles,
  when,
} from "./core.js";
// ──────────────────────────────────────────────────────────────────────
// Permission matrices — role × resource × action
// ──────────────────────────────────────────────────────────────────────
export type {
  ConnectEventsOptions,
  DynamicPermissionMatrix,
  DynamicPermissionMatrixConfig,
  PermissionEventBus,
} from "./dynamic.js";
export { createDynamicPermissionMatrix, createOrgPermissions } from "./dynamic.js";
// ──────────────────────────────────────────────────────────────────────
// Static authorization analysis — explain / introspect without a request
// ──────────────────────────────────────────────────────────────────────
export {
  type AccessExplanation,
  collectPublicSurface,
  describePermission,
  describePermissionMap,
  explainAccess,
  type PermissionRequirement,
} from "./explain.js";
// ──────────────────────────────────────────────────────────────────────
// Field-level permissions
// ──────────────────────────────────────────────────────────────────────
export type {
  FieldPermission,
  FieldPermissionMap,
  FieldPermissionType,
  FieldWritePermissionResult,
} from "./fields.js";
export {
  applyFieldReadPermissions,
  applyFieldWritePermissions,
  fields,
  resolveEffectiveRoles,
} from "./fields.js";
export { conjoinPolicyFilters } from "./filter-merge.js";
// ──────────────────────────────────────────────────────────────────────
// Per-record grants — subject × record × mode (record sharing)
// ──────────────────────────────────────────────────────────────────────
export type { GrantMode, GrantResolution, RequireGrantOptions } from "./grants.js";
export { GRANT_MODES, modeSatisfies, requireGrant } from "./grants.js";
// ──────────────────────────────────────────────────────────────────────
// Role hierarchy
// ──────────────────────────────────────────────────────────────────────
export type { RoleHierarchy } from "./roleHierarchy.js";
export { createRoleHierarchy } from "./roleHierarchy.js";
// ──────────────────────────────────────────────────────────────────────
// Scope-bound checks — org/service/team/scope-context
// ──────────────────────────────────────────────────────────────────────
export {
  requireOrgInScope,
  requireOrgMembership,
  requireOrgRole,
  requireScopeContext,
  requireServiceScope,
  requireTeamMembership,
} from "./scope.js";
// ──────────────────────────────────────────────────────────────────────
// Types
// ──────────────────────────────────────────────────────────────────────
export type {
  AuthorizationDecision,
  DataPolicy,
  PermissionCheck,
  PermissionContext,
  UserBase,
} from "./types.js";
export { getUserRoles, normalizeRoles } from "./types.js";

// ──────────────────────────────────────────────────────────────────────
// Convenience presets — common patterns in one call
// ──────────────────────────────────────────────────────────────────────
import { deprecatedNamespace } from "../logger/deprecation.js";
import * as presets from "./presets.js";

export {
  buildPermissionMatrix,
  buildRouteManifest,
  introspectCheck,
  introspectModule,
  introspectRegistry,
  type PermissionEntry,
  type PermissionEntryType,
  type PermissionMatrix,
  type PermissionMatrixOptions,
  type PermissionMatrixRegistry,
  type RouteManifestRegistry,
} from "./matrix.js";
export {
  adminOnly,
  authenticated,
  fullPublic,
  ownerWithAdminBypass,
  type PermissionOverrides,
  permissionMatrix,
  publicRead,
  publicReadAdminWrite,
  readOnly,
} from "./presets.js";
export type {
  ResourceRateLimitContext,
  ResourceRateLimitDecision,
  ResourceRateLimiter,
  ResourceRateLimitPolicy,
} from "./resourceRateLimit.js";
export {
  createMemoryResourceRateLimiter,
  resolveResourceRateLimiter,
} from "./resourceRateLimit.js";
/**
 * Namespace alias for the preset bundles.
 *
 * @deprecated Import the preset itself: `import { publicRead } from
 * '@classytic/arc/permissions'` then `permissions: publicRead()`. Warns once per
 * process; removed in the next minor.
 */
export const permissions: typeof presets = /* @__PURE__ */ deprecatedNamespace(
  presets,
  "The `permissions` namespace export",
  "Import the preset directly: `import { publicRead } from '@classytic/arc/permissions'`.",
);
