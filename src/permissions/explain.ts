/**
 * Static authorization analysis (arc 2.30).
 *
 * The payoff of decisions-as-data + immutable `PermissionCheckMeta`: you can
 * answer "who can do X, and why" WITHOUT running a request. Combinators
 * (`allOf`/`anyOf`) already aggregate their children's meta, so these read a
 * single introspectable requirement off any composed check.
 *
 * Two primitives:
 *   - {@link describePermission} — the static requirement (public / roles /
 *     authenticated). The building block for a permission matrix, an OpenAPI
 *     security section, or an MCP tool description.
 *   - {@link explainAccess} — evaluate that requirement against a principal's
 *     roles: `allow` / `deny` are DEFINITIVE from metadata; `conditional` means
 *     the check reads request-time state (custom auth, service scope, ownership,
 *     grants) so the real decision happens per request — never guessed here.
 *
 * This is the framework-owned version of the introspection hosts hand-roll (e.g.
 * a `/permissions/matrix` endpoint): one source of truth for what a gate
 * requires, so a UI's "can I?" and the server's actual enforcement can't drift.
 */

import type { PermissionCheck } from "./types.js";

/**
 * The statically-known requirement of a permission check.
 *
 * - `public` — `allowPublic()`; anyone passes.
 * - `roles` — grants if the caller holds ANY of these (platform OR org roles,
 *   unioned — matches how `requireRoles`/`requireOrgRole`/`anyOf` compose).
 * - `scoped` — grants only within a caller SCOPE dimension (`_scopeContext`,
 *   e.g. `{ branchRole: "head_office" }`), optionally combined with `roles`. The
 *   scope dimensions are known statically even though their per-request VALUES
 *   aren't, so a consumer that holds the caller's scope (a FE that knows the
 *   active branch's role) can decide it client-side — the piece a flat `roles`
 *   requirement could not express.
 * - `member` — any MEMBER of the caller's active organization passes
 *   (`requireOrgMembership()`), or a holder of one of `roles` when it is an `anyOf`
 *   with role branches. Membership is a fact the client holds, so it is decidable.
 * - `authenticated` — the check reads request-time facts (custom auth, service
 *   scope, ownership, grants) that no static analysis can decide; the definitive
 *   answer is computed per request. Treat as "server decides".
 *
 * `roles`, `scoped` and `member` say what a PERSON needs. `serviceScopes` beside
 * them: an API key holding any of those scopes passes too, without the roles.
 */
export type PermissionRequirement =
  | {
      readonly kind: "public";
      /**
       * `true` for `allowPublic({ policy })`: anyone passes the gate, but a row
       * policy narrows what they can read or write. Absent for a plain
       * `allowPublic()`, which exposes every row the query asks for. The access
       * DECISION is the same (allow); the exposure is not, and an audit of the
       * public surface needs to tell them apart.
       */
      readonly rowFiltered?: true;
    }
  | {
      readonly kind: "roles";
      readonly roles: readonly string[];
      /** An API key holding ANY of these scopes passes too (a service branch of an `anyOf`). */
      readonly serviceScopes?: readonly string[];
      /**
       * `true` when these roles are NECESSARY but not SUFFICIENT — the gate is an
       * `allOf(...)` that also carries an opaque runtime branch (ownership /
       * custom / dynamic / flow-mode …) or a second role list these do not cover. A
       * role MATCH is then `conditional`; a MISMATCH is still a definitive `deny`.
       */
      readonly conditional?: boolean;
    }
  | {
      readonly kind: "scoped";
      /** Required scope dimensions: `value` string = must equal; `undefined` = must be present. */
      readonly scope: Readonly<Record<string, string | undefined>>;
      /** Roles ALSO required alongside the scope (union of platform + org roles), if any. */
      readonly roles?: readonly string[];
      /** See `roles.serviceScopes`. */
      readonly serviceScopes?: readonly string[];
      /** See `roles.conditional` — the composite also has an opaque/contradictory branch. */
      readonly conditional?: boolean;
    }
  | {
      readonly kind: "member";
      /** Roles that ALSO grant without membership (the role branches of an `anyOf`). */
      readonly roles?: readonly string[];
      /** See `roles.serviceScopes`. */
      readonly serviceScopes?: readonly string[];
      /** See `roles.conditional`. */
      readonly conditional?: boolean;
    }
  | { readonly kind: "authenticated" }
  /**
   * Nobody passes — an explicit `denyAll()`. Distinct from "no rule found",
   * which is `public` (public-by-omission): one is a closed door, the other is
   * an open one, and before this existed both were reported as `authenticated`.
   */
  | { readonly kind: "denied" };

/**
 * Extract a check's static requirement from its `PermissionCheckMeta`. Public
 * wins; then a scope-context gate (optionally with roles); then the union of
 * platform + org roles a role gate declares; otherwise "authenticated"
 * (auth-required / custom / request-time checks). An `allOf` that couldn't be
 * fully captured statically carries `conditional: true` (see `_conditional`).
 */
export function describePermission(check: PermissionCheck): PermissionRequirement {
  // FIRST — a closed door cannot be softened by anything below it.
  if (check._isDenied || check._deniedWhen?.() === true) return { kind: "denied" };
  if (check._isPublic)
    return check._rowPolicy ? { kind: "public", rowFiltered: true } : { kind: "public" };
  const roles = [...(check._roles ?? []), ...(check._orgRoles ?? [])];
  const scope = check._scopeContext;
  const conditional = check._conditional === true;
  // `conditional` is present only when true, so a published requirement has one stable shape.
  const flag = conditional ? { conditional: true } : {};
  const keys = check._serviceScopes?.length ? { serviceScopes: [...check._serviceScopes] } : {};
  if (scope && Object.keys(scope).length > 0) {
    return roles.length > 0
      ? { kind: "scoped", scope, roles, ...keys, ...flag }
      : { kind: "scoped", scope, ...keys, ...flag };
  }
  if (check._orgPermission === "membership") {
    return { kind: "member", ...(roles.length > 0 ? { roles } : {}), ...keys, ...flag };
  }
  if (roles.length > 0) return { kind: "roles", roles, ...keys, ...flag };
  return { kind: "authenticated" };
}

/** Result of {@link explainAccess}. */
export interface AccessExplanation {
  /**
   * `allow` / `deny` are DEFINITIVE from static metadata (public, or a role
   * match against the supplied principal). `conditional` means the gate reads
   * request-time state, so the real decision is made per request — this is not a
   * denial, it is "cannot be determined statically".
   */
  decision: "allow" | "deny" | "conditional";
  /** Human-readable rationale, safe to surface in a UI or an audit report. */
  reason: string;
  /** The check's static requirement (the same value {@link describePermission} returns). */
  requirement: PermissionRequirement;
}

/**
 * Explain whether a principal (by roles) passes a permission check, from static
 * metadata alone — for permission-matrix UIs, docs, and audits. Omit `principal`
 * to get the requirement-only view (roles → `conditional`).
 *
 * @example
 * explainAccess(requireRoles("admin"), { roles: ["editor"] })
 * // → { decision: "deny", reason: "requires one of: admin", requirement: { kind: "roles", roles: ["admin"] } }
 */
export function explainAccess(
  check: PermissionCheck,
  principal?: {
    roles?: readonly string[];
    orgRoles?: readonly string[];
    /** The caller's scope-context values (e.g. `{ branchRole: "head_office" }`) — supply to decide a `scoped` gate. */
    scope?: Readonly<Record<string, string | undefined>>;
    /** Whether the caller is a member of the active organization — supply to decide a `member` gate. */
    member?: boolean;
    /** The scopes an API key was granted; `[]` = a person. Absent, a gate a key may also pass is never a definitive deny. */
    serviceScopes?: readonly string[];
  },
): AccessExplanation {
  const requirement = describePermission(check);

  /**
   * DEFINITIVE, and checked before everything else. `denyAll()` is the one gate
   * whose answer needs no principal and no request — reporting it as
   * `conditional` (which "authenticated" does) tells a UI to render the action
   * and find out later, and later is a 403 the user cannot act on.
   */
  if (requirement.kind === "denied") {
    return { decision: "deny", reason: "denied to everyone", requirement };
  }
  if (requirement.kind === "public") {
    return {
      decision: "allow",
      reason: requirement.rowFiltered
        ? "public — no authentication required; rows narrowed by a policy"
        : "public — no authentication required",
      requirement,
    };
  }
  if (requirement.kind === "authenticated") {
    return {
      decision: "conditional",
      reason: "requires authentication; decided per request",
      requirement,
    };
  }

  const lists = check._roleLists ?? (requirement.roles ? [requirement.roles] : []);
  const keyScopes = requirement.serviceScopes;
  if (keyScopes) {
    const matched = keyScopes.filter((s) => principal?.serviceScopes?.includes(s));
    if (matched.length > 0) {
      const conditional = "conditional" in requirement && requirement.conditional === true;
      return {
        decision: conditional ? "conditional" : "allow",
        reason: `API key scope(s) ${matched.join(", ")}${conditional ? "; additional runtime conditions apply" : ""}`,
        requirement,
      };
    }
    const forPerson = explainForPerson(requirement, principal, lists);
    // Nobody said whether the caller is an API key, and one with the scope would pass.
    return forPerson.decision === "deny" && principal?.serviceScopes === undefined
      ? {
          ...forPerson,
          decision: "conditional",
          reason: `${forPerson.reason}; or an API key with ${keyScopes.join(", ")}`,
        }
      : forPerson;
  }
  return explainForPerson(requirement, principal, lists);
}

/**
 * The verdict from roles, membership and scope alone, for a requirement those can decide.
 * `lists`: a co-required role is needed from EACH.
 */
function explainForPerson(
  requirement: Extract<PermissionRequirement, { kind: "roles" | "scoped" | "member" }>,
  principal: Parameters<typeof explainAccess>[1],
  lists: ReadonlyArray<readonly string[]>,
): AccessExplanation {
  const held = new Set([...(principal?.roles ?? []), ...(principal?.orgRoles ?? [])]);
  const lacksRole = lists.some((list) => !list.some((r) => held.has(r)));
  const listsText = lists.map((list) => list.join(", ")).join("; and one of: ");

  if (requirement.kind === "member") {
    const via = requirement.roles?.length ? ` or one of: ${requirement.roles.join(", ")}` : "";
    const reason = `requires membership of the active organization${via}`;
    const byRole = requirement.roles?.filter((r) => held.has(r)) ?? [];
    if (byRole.length === 0) {
      if (principal?.member === undefined) return { decision: "conditional", reason, requirement };
      if (!principal.member) return { decision: "deny", reason, requirement };
    }
    const holds = byRole.length > 0 ? `role(s) ${byRole.join(", ")}` : "organization membership";
    return requirement.conditional
      ? {
          decision: "conditional",
          reason: `has ${holds}; additional runtime conditions apply`,
          requirement,
        }
      : { decision: "allow", reason: `granted via ${holds}`, requirement };
  }

  if (requirement.kind === "scoped") {
    const scopeReason = describeScope(requirement.scope);
    const rolesReason = lists.length > 0 ? `role(s) ${listsText} + ` : "";
    // A missing co-required role is a definitive deny even before scope.
    if (principal && lacksRole) {
      return { decision: "deny", reason: `requires ${rolesReason}${scopeReason}`, requirement };
    }
    // Without the caller's scope the deciding fact is unknown — per request.
    if (!principal?.scope) {
      return {
        decision: "conditional",
        reason: `requires ${rolesReason}${scopeReason}`,
        requirement,
      };
    }
    // A scope MISMATCH is a definitive deny — the necessary scope failed
    // (contradictory-conjunction gates land here for at least one branch too).
    const scopeOk = Object.entries(requirement.scope).every(([dim, val]) =>
      val === undefined ? principal.scope?.[dim] !== undefined : principal.scope?.[dim] === val,
    );
    if (!scopeOk) {
      return { decision: "deny", reason: `requires ${rolesReason}${scopeReason}`, requirement };
    }
    // Scope (and role) satisfied. If an opaque branch remains, holding them is
    // necessary but not sufficient → conditional; otherwise a genuine allow.
    if (requirement.conditional) {
      return {
        decision: "conditional",
        reason: `in scope ${scopeReason}; additional runtime conditions apply`,
        requirement,
      };
    }
    return { decision: "allow", reason: `granted in scope: ${scopeReason}`, requirement };
  }

  // roles
  const rolesText = `requires one of: ${listsText}`;
  if (!principal) {
    return { decision: "conditional", reason: rolesText, requirement };
  }
  if (lacksRole) {
    // A necessary role is absent — definitive deny whether or not the composite
    // has other conditions (the conjunction can't pass without the role).
    return { decision: "deny", reason: rolesText, requirement };
  }
  const matched = [...new Set(lists.flat())].filter((r) => held.has(r));
  // Role held. If the gate is an `allOf` with an opaque runtime branch, holding
  // the role is necessary but NOT sufficient — the ownership/custom/dynamic check
  // still decides per request, so this is `conditional`, not a static `allow`.
  if (requirement.conditional) {
    return {
      decision: "conditional",
      reason: `has role(s) ${matched.join(", ")}; additional runtime conditions apply`,
      requirement,
    };
  }
  return { decision: "allow", reason: `granted via role(s): ${matched.join(", ")}`, requirement };
}

/** Render a scope-context requirement as a readable clause: `branchRole=head_office`. */
function describeScope(scope: Readonly<Record<string, string | undefined>>): string {
  return Object.entries(scope)
    .map(([dim, val]) => (val === undefined ? `${dim} (any)` : `${dim}=${val}`))
    .join(", ");
}

/**
 * Introspect a whole permission map (`{ list, get, create, ... }` or any
 * action→check record) into `action → requirement`. The reusable core of a
 * `/permissions/matrix` endpoint or an access audit — framework-owned, so a host
 * never hand-rolls `(check as any)._roles` peeking. Undefined slots (a CRUD op
 * with no gate = public-by-omission) surface as `public` so the inventory is
 * honest about what's exposed.
 */
export function describePermissionMap(
  permissions: Readonly<Record<string, PermissionCheck | undefined>>,
): Record<string, PermissionRequirement> {
  const out: Record<string, PermissionRequirement> = {};
  for (const [action, check] of Object.entries(permissions)) {
    out[action] = check ? describePermission(check) : { kind: "public" };
  }
  return out;
}

/**
 * The public attack surface of a permission map — the actions reachable with NO
 * authentication (explicit `allowPublic()` or public-by-omission). Empty is the
 * healthy default for a protected resource; a non-empty list is what a
 * "what's exposed?" audit report should show.
 */
export function collectPublicSurface(
  permissions: Readonly<Record<string, PermissionCheck | undefined>>,
): string[] {
  return Object.entries(describePermissionMap(permissions))
    .filter(([, req]) => req.kind === "public")
    .map(([action]) => action);
}
