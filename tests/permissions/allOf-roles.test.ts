/**
 * What `allOf` publishes when several branches are gated by roles. The published roles must never
 * promise access the server refuses, and `deny` must never contradict what the server grants.
 */

import { describe, expect, it } from "vitest";
import { describePermissionForOpenApi } from "../../src/docs/openapi/operations.js";
import {
  allOf,
  anyOf,
  describePermission,
  evaluatePermissionDecision,
  explainAccess,
  requireAuth,
  requireOrgMembership,
  requireOrgRole,
  requireOwnership,
  requirePlatformRole,
  requireRoles,
  requireScopeContext,
  requireServiceScope,
} from "../../src/permissions/index.js";
import { buildPermissionMatrix, introspectCheck } from "../../src/permissions/matrix.js";
import type { PermissionCheck, PermissionContext } from "../../src/permissions/types.js";
import { describePermission as describeForRegistry } from "../../src/registry/describe.js";

const manage = requireRoles("admin", "manager");

describe("allOf of plain role lists of one kind publishes the roles they share", () => {
  it("states the intersection, as a definitive requirement", () => {
    const gate = allOf(manage, requireRoles("manager", "accountant", "admin"));
    expect(describePermission(gate)).toEqual({ kind: "roles", roles: ["admin", "manager"] });
    expect(introspectCheck(gate)).toEqual({ type: "roles", roles: ["admin", "manager"] });
    expect(explainAccess(gate, { roles: ["manager"] }).decision).toBe("allow");
    expect(explainAccess(gate, { roles: ["accountant"] }).decision).toBe("deny");
  });

  it("keeps organization roles organization roles", () => {
    const gate = allOf(requireOrgRole("owner", "admin"), requireOrgRole("admin", "clerk"));
    expect(gate._orgRoles).toEqual(["admin"]);
    expect(gate._roles).toBeUndefined();
  });

  it("holds through nesting, beside requireAuth and beside a scope", () => {
    const nested = allOf(requireAuth(), allOf(manage, requireRoles("manager")), manage);
    expect(describePermission(nested)).toEqual({ kind: "roles", roles: ["manager"] });
    const scoped = allOf(allOf(manage, requireScopeContext("branchRole", "hq")), manage);
    expect(describePermission(scoped)).toEqual({
      kind: "scoped",
      scope: { branchRole: "hq" },
      roles: ["admin", "manager"],
    });
  });

  it("someone holding one role from each list is not told they are refused", () => {
    const gate = allOf(requireRoles("a", "b"), requireRoles("b", "c"));
    expect(introspectCheck(gate)).toEqual({ type: "roles", roles: ["b"] });
    expect(explainAccess(gate, { roles: ["a", "c"] }).decision).toBe("allow");
    const refused = explainAccess(gate, { roles: ["a"] });
    expect(refused.decision).toBe("deny");
    expect(refused.reason).toBe("requires one of: a, b; and one of: b, c");
  });
});

describe("a conjunction flat roles cannot state is conditional", () => {
  const cases: Array<[string, PermissionCheck, string[]]> = [
    ["no shared role", allOf(manage, requireRoles("auditor")), ["auditor"]],
    ["different kinds", allOf(requireRoles("admin"), requireOrgRole("admin", "x")), ["admin"]],
    ["platform-only beside any", allOf(requirePlatformRole("admin"), manage), ["admin"]],
    [
      "a branch with a condition of its own",
      allOf(manage, allOf(requireRoles("manager"), requireOwnership("ownerId"))),
      ["manager"],
    ],
    [
      "a branch an API key passes",
      allOf(anyOf(manage, requireServiceScope("write")), requireRoles("admin")),
      ["admin"],
    ],
  ];

  it.each(cases)("%s", (_name, gate, roles) => {
    expect(introspectCheck(gate)).toEqual({ type: "roles", roles, conditional: true });
    expect(explainAccess(gate, { roles, serviceScopes: [] }).decision).not.toBe("allow");
    expect(explainAccess(gate, { roles: ["nobody"], serviceScopes: [] }).decision).toBe("deny");
  });

  it("a union over such a conjunction stays conditional", () => {
    const either = anyOf(allOf(requireRoles("a", "b"), requireRoles("b", "c")), manage);
    expect(describePermission(either)).toMatchObject({ kind: "roles", conditional: true });
    expect(explainAccess(either, { roles: ["a", "c"] }).decision).toBe("conditional");
  });
});

describe("a role that is only an alternative to membership is not published as required", () => {
  const staff = anyOf(requireRoles("admin"), requireOrgMembership());

  it("alone it stays `member`, conditional beside an opaque branch", () => {
    expect(introspectCheck(allOf(requireAuth(), staff))).toEqual({
      type: "member",
      roles: ["admin"],
    });
    const owned = allOf(staff, requireOwnership("ownerId"));
    expect(introspectCheck(owned)).toEqual({
      type: "member",
      roles: ["admin"],
      conditional: true,
    });
    expect(explainAccess(owned, { member: true }).decision).toBe("conditional");
    expect(explainAccess(owned, { member: false }).decision).toBe("deny");
  });

  it("beside a role gate only that gate's roles are required", () => {
    expect(introspectCheck(allOf(staff, requireOrgRole("clerk")))).toEqual({
      type: "roles",
      roles: ["clerk"],
      conditional: true,
    });
  });

  it("beside a scope the escape role is left out", () => {
    expect(introspectCheck(allOf(staff, requireScopeContext("branchRole", "hq")))).toEqual({
      type: "scoped",
      roles: [],
      scope: { branchRole: "hq" },
      conditional: true,
    });
  });
});

describe("no published description drops the flag", () => {
  const gate = allOf(requireRoles("admin"), requireOwnership("ownerId"));

  it("matrix (CRUD, action, aggregation, route), registry and OpenAPI", () => {
    const { modules } = buildPermissionMatrix({
      registry: {
        getAll: () => [
          {
            name: "order",
            permissions: { update: gate },
            actions: [{ name: "close", permissions: gate }],
            aggregations: [{ name: "sales", permissions: gate }],
            customRoutes: [{ method: "GET", path: "/x", capability: "export", permissions: gate }],
          },
        ],
      },
    });
    const entry = { type: "roles", roles: ["admin"], conditional: true };
    expect(modules.order).toEqual({
      update: entry,
      "action:close": entry,
      "agg:sales": entry,
      export: entry,
    });
    expect(describeForRegistry(gate)).toMatchObject({ roles: ["admin"], conditional: true });
    expect(describePermissionForOpenApi(gate)).toMatchObject({ conditional: true });
  });
});

describe("the static verdict against enforcement, for every role set", () => {
  const names = ["a", "b", "c"];
  const subsets = Array.from({ length: 8 }, (_, bits) => names.filter((_n, i) => bits & (1 << i)));
  const leaves = subsets.filter((s) => s.length > 0).map((s) => requireRoles(...s));
  const gates = leaves.flatMap((x) =>
    leaves.flatMap((y) => [
      allOf(x, y),
      allOf(allOf(x, y), requireRoles("b", "c")),
      anyOf(allOf(x, y), requireRoles("c")),
      allOf(anyOf(allOf(x, y), requireRoles("c")), requireRoles("a", "b")),
    ]),
  );

  it("`allow` is granted and `deny` is refused", async () => {
    let decided = 0;
    for (const gate of gates) {
      for (const roles of subsets) {
        const ctx = { user: { id: "u", role: roles }, request: {} } as unknown as PermissionContext;
        const { effect } = await evaluatePermissionDecision(gate, ctx);
        const { decision } = explainAccess(gate, { roles });
        if (decision === "conditional") continue;
        decided++;
        expect({ roles, gate: describePermission(gate), effect }).toMatchObject({
          effect: decision,
        });
      }
    }
    expect(decided).toBeGreaterThan(800);
  });
});
