/**
 * Soft Delete Preset
 *
 * Adds routes for listing deleted items and restoring them.
 * The actual soft-delete behavior (deletedAt field, query filtering)
 * is handled by the repository/adapter layer (e.g., MongoKit's softDelete plugin).
 */

import { requireRoles } from "../permissions/index.js";
import type {
  PresetController,
  PresetResult,
  ResourcePermissions,
  RouteDefinition,
} from "../types/index.js";

export function softDeletePreset(): PresetResult {
  // `_presetSource` is an internal marker the MCP layer reads to
  // attribute tool origins ("preset:softDelete vs user-authored route").
  // Carried as a sidecar field so it doesn't change RouteDefinition's
  // public surface; collision diagnostics in `createMcpServer.ts` use
  // it to auto-namespace preset routes around user `actions.restore`
  // instead of crashing the boot. Routes are runtime-frozen after
  // `defineResource` so the field is set once at preset-emit time.
  return {
    name: "softDelete",
    routes: (
      permissions: ResourcePermissions,
      controller: PresetController<"getDeleted" | "restore">,
    ): RouteDefinition[] => {
      const adminOnly = requireRoles(["admin"]);
      const restore = permissions.update ?? adminOnly;
      // A public list says the LIVE records are public; what was deleted is for whoever may restore it.
      const deleted = permissions.list?._isPublic ? restore : (permissions.list ?? adminOnly);
      return [
        {
          method: "GET",
          path: "/deleted",
          handler: controller.getDeleted,
          summary: "Get soft-deleted items",
          permissions: deleted,
          operation: "listDeleted",
          _tenantSlot: "list",
          _presetSource: "softDelete",
        },
        {
          method: "POST",
          path: "/:id/restore",
          handler: controller.restore,
          summary: "Restore soft-deleted item",
          permissions: restore,
          operation: "restore",
          _tenantSlot: "update",
          _presetSource: "softDelete",
        },
      ];
    },
  };
}
