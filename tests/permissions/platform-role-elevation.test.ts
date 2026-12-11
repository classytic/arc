/**
 * `requirePlatformRole` decides on the caller's own platform role. Elevation crosses organization
 * boundaries; it grants no platform role. An app that lets `staff` elevate must not have elevated
 * staff clear a superadmin-only gate. `requireRoles` keeps its documented org-layer pass.
 */
import { describe, expect, it } from "vitest";
import { requirePlatformRole, requireRoles } from "../../src/permissions/index.js";
import type { PermissionContext } from "../../src/permissions/types.js";

function elevatedCtx(platformRoles: string[]): PermissionContext {
  const scope = { kind: "elevated", userId: "u", organizationId: "o", elevatedBy: "u" };
  return {
    user: { id: "u", role: platformRoles },
    request: { scope },
    scope,
    resource: "people",
    action: "update",
  } as unknown as PermissionContext;
}

const allowed = async (check: ReturnType<typeof requirePlatformRole>, ctx: PermissionContext) => {
  const result = await check(ctx);
  return (
    result === true ||
    (typeof result === "object" &&
      result !== null &&
      "granted" in result &&
      result.granted === true)
  );
};

describe("requirePlatformRole under elevation", () => {
  it("elevated staff does NOT pass a superadmin-only gate", async () => {
    expect(await allowed(requirePlatformRole("superadmin"), elevatedCtx(["staff"]))).toBe(false);
  });

  it("an elevated caller with no platform role does NOT pass", async () => {
    expect(await allowed(requirePlatformRole("superadmin"), elevatedCtx([]))).toBe(false);
  });

  it("an elevated superadmin passes (its own role decides)", async () => {
    expect(await allowed(requirePlatformRole("superadmin"), elevatedCtx(["superadmin"]))).toBe(
      true,
    );
  });

  it("staff passes a gate that names staff, elevated or not", async () => {
    expect(await allowed(requirePlatformRole("superadmin", "staff"), elevatedCtx(["staff"]))).toBe(
      true,
    );
  });
});

describe("requireRoles keeps its org-layer elevation pass", () => {
  it("elevated staff passes requireRoles with the default includeOrgRoles", async () => {
    expect(await allowed(requireRoles(["admin"]), elevatedCtx(["staff"]))).toBe(true);
  });

  it("includeOrgRoles: false consults platform roles only", async () => {
    expect(
      await allowed(
        requireRoles(["superadmin"], { includeOrgRoles: false }),
        elevatedCtx(["staff"]),
      ),
    ).toBe(false);
  });
});
