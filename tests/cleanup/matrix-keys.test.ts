/**
 * The Data Cleanup Center is in the resource registry and every route declares a `capability`, so the permission
 * matrix publishes `data-cleanup.recipes|preview|run|get|manage` from each route's real gate: a dashboard gates its
 * entry on `data-cleanup.recipes` instead of a proxy key.
 */
import { afterEach, describe, expect, it } from "vitest";
import { createDataCleanupModule } from "../../src/cleanup/index.js";
import {
  buildPermissionMatrix,
  type PermissionMatrixRegistry,
  requireRoles,
} from "../../src/permissions/index.js";
import { createTestApp, type TestAppContext } from "../../src/testing/index.js";
import {
  draftsRecipe,
  fixedNow,
  manualQueue,
  memEvidenceStore,
  memRunStore,
  seqId,
} from "./_harness.ts";

let ctx: TestAppContext | undefined;
afterEach(async () => {
  await ctx?.close();
  ctx = undefined;
});

describe("data cleanup in the permission matrix", () => {
  it("publishes a key per route, carrying that route's gate", async () => {
    const module = createDataCleanupModule({
      recipes: [draftsRecipe()],
      runStore: memRunStore(),
      evidenceStore: memEvidenceStore(),
      jobQueue: manualQueue(),
      permissions: {
        view: requireRoles(["superadmin", "auditor"]),
        execute: requireRoles(["superadmin"]),
      },
      generateId: seqId(),
      now: fixedNow(),
    });
    type Resources = NonNullable<NonNullable<Parameters<typeof createTestApp>[0]>["resources"]>;
    const resources = (module.resources as () => Resources)();
    ctx = await createTestApp({ db: false, authMode: "none", sensible: false, resources });
    const registry = (ctx.app as unknown as { arc: { registry: PermissionMatrixRegistry } }).arc
      .registry;
    const keys = buildPermissionMatrix({ registry }).modules["data-cleanup"] ?? {};
    expect(Object.keys(keys).sort()).toEqual(["get", "manage", "preview", "recipes", "run"]);
    expect(keys.recipes).toEqual({ type: "roles", roles: ["superadmin", "auditor"] });
    expect(keys.run).toEqual({ type: "roles", roles: ["superadmin"] });
  });
});
