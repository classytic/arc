/**
 * What an `allOf` publishes about roles, from the role lists its branches publish.
 *
 * Every list is NECESSARY, so any one of them is a true "you need one of these"; their intersection is
 * sufficient only when each is a plain list of the same kind. Metadata only: enforcement never reads it.
 */

import type { PermissionCheck } from "./types.js";

type ConjoinedRoles = Pick<
  PermissionCheck,
  "_roles" | "_orgRoles" | "_serviceScopes" | "_orgPermission" | "_roleLists" | "_conditional"
>;

const rolesOf = (c: PermissionCheck): readonly string[] => [
  ...(c._roles ?? []),
  ...(c._orgRoles ?? []),
];

/** Which roles a list counts: platform, org or both. A list of mixed kinds has none. */
const kindOf = (c: PermissionCheck): string | undefined => {
  if (c._roles?.length && c._orgRoles?.length) return undefined;
  if (c._orgRoles?.length) return "org";
  return c._platformOnly ? "platform" : "any";
};

/** Holding one of the listed roles is all this branch asks of a person, besides its `_scopeContext`. */
const isPlain = (c: PermissionCheck): boolean => !c._conditional && !c._serviceScopes?.length;

/** One role from EACH of these lists is needed; a check that states none has its one flat list. */
export const roleListsOf = (c: PermissionCheck): ReadonlyArray<readonly string[]> =>
  c._roleLists ?? [rolesOf(c)];

export const hasRoles = (c: PermissionCheck): boolean => rolesOf(c).length > 0;

/** The role metadata of a conjunction. Pinned by `tests/permissions/allOf-roles.test.ts`. */
export function conjoinRoles(checks: readonly PermissionCheck[]): ConjoinedRoles {
  // `anyOf(role, membership)`: its roles are one way in, not a requirement.
  const memberOrRole = checks.filter((c) => c._orgPermission && hasRoles(c));
  const branches = checks.filter((c) => !c._orgPermission && hasRoles(c));
  const [only] = branches;

  if (!only) {
    const [member] = memberOrRole;
    if (!member) return {};
    // A `scoped` description reads roles as required too, so beside a scope the escape roles go unsaid.
    if (checks.some((c) => c._scopeContext)) return { _conditional: true };
    return {
      ...copyRoles(member),
      _orgPermission: member._orgPermission,
      ...(memberOrRole.length > 1 ? { _conditional: true } : {}),
    };
  }
  const opaque = memberOrRole.length > 0 ? { _conditional: true } : {};
  if (branches.length === 1) return { ...copyRoles(only), ...opaque };

  const lists = branches.flatMap(roleListsOf);
  const shared = [...new Set(lists[0])].filter((r) => lists.every((list) => list.includes(r)));
  const kind = kindOf(only);
  if (shared.length > 0 && kind && branches.every((c) => isPlain(c) && kindOf(c) === kind)) {
    // Someone holding a role from each list passes without a shared one, unless the shared roles ARE a list.
    const exact = lists.some((list) => list.every((r) => shared.includes(r)));
    return {
      ...(kind === "org" ? { _orgRoles: shared } : { _roles: shared }),
      ...(exact ? {} : { _roleLists: lists }),
      ...opaque,
    };
  }

  const narrowest = branches.reduce((a, b) => (rolesOf(b).length < rolesOf(a).length ? b : a));
  return { ...copyRoles(narrowest), _roleLists: lists, _conditional: true };
}

function copyRoles(c: PermissionCheck): ConjoinedRoles {
  return {
    ...(c._roles?.length ? { _roles: [...c._roles] } : {}),
    ...(c._orgRoles?.length ? { _orgRoles: [...c._orgRoles] } : {}),
    ...(c._serviceScopes?.length ? { _serviceScopes: [...c._serviceScopes] } : {}),
    ...(c._roleLists ? { _roleLists: c._roleLists } : {}),
  };
}
