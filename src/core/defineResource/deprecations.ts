/**
 * Phase 0 side channel: warn (once per process) about deprecated config spellings, named
 * and fixed by `ARC_DEPRECATIONS`. Reads the CALLER's config, never the normalised copy:
 * Phase 0 itself produces `disabledRoutes` / `disableDefaultRoutes` from `crud` and
 * `customRoutesOnly`. Preset routes are checked where presets merge (`presets/`).
 */

import { warnDeprecated } from "../../logger/deprecation.js";
import { type ArcDeprecationId, arcDeprecation } from "../../meta/apiChanges.js";
import type { ResourceConfig } from "../../types/index.js";

function warn(id: ArcDeprecationId, where: string): void {
  const row = arcDeprecation(id);
  warnDeprecated(row.warnKey, `Use ${row.replacement} ${where}.`);
}

/** Caller-config facts that normalisation erases: deprecated resource keys and explicit strict flags. */
export interface DeclaredConfigFacts {
  readonly deprecatedKeys: readonly ArcDeprecationId[];
  readonly strictSchemas?: boolean;
  readonly strictPermissions?: boolean;
}

/** The {@link DeclaredConfigFacts} of the caller's config, before Phase 0 rewrites it. */
export function declaredConfigFacts<TDoc>(config: ResourceConfig<TDoc>): DeclaredConfigFacts {
  const deprecatedKeys: ArcDeprecationId[] = [];
  if (config.disableDefaultRoutes !== undefined)
    deprecatedKeys.push("resource.disableDefaultRoutes");
  if (config.disabledRoutes !== undefined) deprecatedKeys.push("resource.disabledRoutes");
  return {
    deprecatedKeys,
    ...(config.strictSchemas !== undefined ? { strictSchemas: config.strictSchemas } : {}),
    ...(config.strictPermissions !== undefined
      ? { strictPermissions: config.strictPermissions }
      : {}),
  };
}

export function warnDeprecatedConfig<TDoc>(config: ResourceConfig<TDoc>): void {
  const where = `(first seen on resource '${config.name}')`;
  if (config.disableDefaultRoutes !== undefined) warn("resource.disableDefaultRoutes", where);
  if (config.disabledRoutes !== undefined) warn("resource.disabledRoutes", where);
  for (const route of config.routes ?? []) {
    const at = `(first seen on ${route.method} ${route.path} of resource '${config.name}')`;
    if (typeof route.handler === "string") warn("route.handler:string", at);
    if (route.controllerMethod !== undefined) warn("route.controllerMethod", at);
    if (typeof route.rawHandler === "string") warn("route.rawHandler:string", at);
  }
}
