# Permissions

**Summary**: v2.10 split the `permissions/` module into `core`, `scope`, `dynamic`. Public import path `@classytic/arc/permissions` is unchanged.
**Sources**: src/permissions/.
**Last updated**: 2026-07-28 (decision contract + AND-composed, kit-portable policy filters — 2.30).

---

## The decision contract

A check returns `boolean | AuthorizationDecision` — pure data, never a mutation:

```ts
import { allow, deny, scopeOf } from "@classytic/arc/permissions";

const canRead: PermissionCheck = (ctx) =>
  isMember(scopeOf(ctx)) ? allow({ policy: { orgId: getOrgId(scopeOf(ctx)) } }) : deny("not a member");
```

- **PDP** `evaluatePermissionDecision(check, ctx)` — transport-neutral evaluation. No request needed, so MCP / jobs / websockets share it.
- **PEP** `applyAuthorizationDecision(decision, req)` — the ONE place a decision's effects land (`policy` → `_policyFilters`, `scope` → `request.scope`, never downgrading existing auth).

Read scope via `scopeOf(ctx)`, never `ctx.request` — that is what lets a combinator hand a child a new context instead of mutating the request, and what makes non-HTTP transports resolve identity.

A permission check returns an `AuthorizationDecision`; normalize any check's result with `normalizeToDecision` ([[removed]] lists the names it replaced).

## Policy filters

Filters from independent sources (tenant preset, ownership grant, an `allOf` branch, a host check) compose with **logical AND** via `conjoinPolicyFilters`. A plain object spread is NOT AND — same key from two sources meant the later silently replaced the earlier, widening a restriction another layer imposed.

Arc emits a Mongo-style operator dialect (`$or`, `$in`, `$and`), normalized at the repository boundary so non-Mongo kits (SQLiteKit, PGKit) don't treat `$and` as a column name.

## Static analysis (no request)

`describePermission` / `describePermissionMap` / `explainAccess` / `collectPublicSurface` answer "who can do X" from metadata. `allow`/`deny` are definitive; `conditional` means the gate reads request-time state and must not be guessed. Roles say what a PERSON needs; an `anyOf` branch only an API key passes adds `serviceScopes` beside them and widens no role. Use instead of hand-rolling a `/permissions/matrix` endpoint.

An `allOf` of several role gates states the roles every branch lists when they are plain lists of one kind (platform-only, organization, either). Otherwise it states one branch's list with `conditional: true`: without one of those roles the caller is refused, with one the server still decides. `PermissionEntry.conditional`, the registry and `x-arc-permission` carry the flag. Someone holding a different role from each list passes on the server without a shared one; `explainAccess` knows (`_roleLists`), a matrix entry does not. Pinned by `tests/permissions/allOf-roles.test.ts`.

`runAuthorizationConformance` ([[testing]]) proves CRUD and aggregation enforce one permission identically.

## Ownership is fail-closed

`ownedByUser` denies with no identity, and denies a record whose `ownerField` is empty (`missingOwner: "allow"` is a bounded legacy opt-in). **The default `ownerField` is `userId`** — a mismatched name makes every record look unowned. For "the owner, or an admin" use `requireOwnership(field, { bypassRoles: [...] })`; the middleware preset bypasses only for elevated platform scope.

## Layout

| File | Responsibility |
|---|---|
| `core.ts` | auth/role/ownership primitives + combinators: `allOf`, `anyOf`, `not`, `when`, `denyAll` |
| `scope.ts` | org/service/team/scope-context checks: `requireOrgMembership`, `requireOrgRole`, `requireServiceScope`, `requireScopeContext`, `requireOrgInScope`, `requireTeamMembership` |
| `dynamic.ts` | runtime permission matrices + cache + cross-node invalidation |
| `fields.ts` | field-level read/write permissions |
| `presets.ts` | pre-composed permission bundles |
| `roleHierarchy.ts` | role inheritance tree |

## Combinators

```ts
allOf(checkA, checkB)      // AND
anyOf(checkA, checkB)      // OR
not(check, reason?)        // inverts result
when(predicate, check)     // conditional
denyAll('reason')          // always 403
```

## Scope-aware helpers

| Helper | Applies to scope kinds | Purpose |
|---|---|---|
| `requireOrgMembership` | member, service, elevated | Any org-bound |
| `requireOrgRole` | member | Humans-only role check |
| `requireServiceScope` | service | Machine OAuth-style scopes |
| `requireScopeContext` | member, service, elevated | Custom dimensions (branchId etc.) |
| `requireOrgInScope` | member, service, elevated | Hierarchy (parent-child orgs) |
| `requireTeamMembership` | member | Team membership |

Full matrix: `docs/getting-started/permissions.mdx`.

## `requireGrant` — per-record grants / record sharing

Subject × record × mode grants (verdict + recipe: `designs/record-sharing.md`). Arc ships the GATE only: `requireGrant({ mode, resolve, bypassRoles })` + the `GRANT_MODES` lattice (`see < list < read < write < manage`, held ≥ required via `modeSatisfies`). Grant STORAGE is a host `defineResource` (tenant-scoped, `audit: true` — DB-agnostic over `RepositoryLike`); `resolve` is structural. Resolutions: `boolean` | `{ mode }` (lattice-checked for single-record ops) | `{ filters }` (list-shaped — flows through `PermissionResult.filters` into the ONE list query; never per-item ACL walks). Fail-closed: resolver throw, empty resolution, and corrupted mode strings all deny. Anonymous callers reach the resolver by design (share links = a signed token referencing a grant ROW with `subjectType: 'link'` — revocable by deleting the row). Turnkey layer: **`@classytic/arc-shares`** (arc-ecosystem) — ShareStore port + adapter, createShares service, revocable HMAC share links, prebuilt permission sets (ownership folded into the resolver — see the package for why anyOf(requireOwnership, requireGrant) would short-circuit). Pinned by `tests/permissions/require-grant.test.ts`.

## CRUD public-by-omission

An omitted CRUD permission mounts the route with **no gate** (unlike custom
routes/actions, which fail boot). Two rules close the trap:

- `readOnly()` returns explicit `denyAll` for create/update/delete; leaving them
  undefined would mean **unauthenticated writes**.
- Boot diagnostic `crud-public-by-omission` (post-preset, reads
  `resolvedConfig`): under `strictPermissions` (the default) ANY ungated CRUD op,
  read or write, is fatal (`error`, thrown with that `code`). With strict off:
  `warn` for an ungated write, `info` when only reads are ungated. State intent —
  `allowPublic()` per read, `fullPublic()`, `authenticated()`, or per-op checks.
  Middleware-only presets (ownedByUser) do NOT count as gates: ownership checks
  no-op for anonymous callers.

## Field-write denial

Default: `onFieldWriteDenied: 'reject'` — `ForbiddenError` listing denied fields. Opt in to silent `strip` per resource. See [[core]] and [[gotchas]] #11.

## Stamp-from-scope vs validate-from-scope

"Compare the request body against the auth user" (`body.authorId`, xAPI actor IFI) is a recurring ask, and arc deliberately ships no body-vs-auth `PermissionCheck`: a `PermissionCheck` answers "can this caller do this action?", not "does this body shape match scope?". Pick by where the field structurally lives.

**Flat field on the document → stamp it.** `fieldRules: { authorId: { systemManaged: true } }` strips the client value at the sanitizer; a `beforeCreate` hook sets it from scope (`ctx.data.authorId = getUserId(ctx.user)`). The client cannot spoof, because the field never reaches the DB from user input — and under the default `onFieldWriteDenied: 'reject'` the attempt fails loudly.

**Nested vendor envelope → validate it.** When the field lives inside a shape you cannot strip without breaking it (`statement.actor.account.name`), compare in `beforeCreate` and throw a domain error naming the item index. Typed against `TDoc`, composes with other validations, no stringly-typed dot-paths.

**Why no `requireActorMatchesAuth()`:** it would overlap both — `fieldRules` already stamps, `beforeCreate` already validates. A permission helper that *looks* like an auth gate but performs data validation is a category error: consumers reach for it when they should be stamping. Fewer, deeper primitives that compose.

**`requireOwnership` is read-side** — it checks the LOADED doc's owner field (`update` / `delete` / row-filter `list`). It never inspects the inbound body and is not a substitute for stamping. See [[core]] for the sanitizer pipeline.

## Dynamic matrix

`permissions/dynamic.ts` computes permissions at runtime from a matrix config, with per-node cache and cross-node invalidation. Use when roles/permissions are DB-backed.

## `permissionMatrix` — arbitrary-gate CRUD matrix

`permissionMatrix({ read, write, delete? }, overrides?)` maps `read` → list/get, `write` → create/update; `delete` defaults to `write`. Gates are any `PermissionCheck` (org roles, ownership, `anyOf`, async) — unlike the fixed role-based presets, it's the generalization every host and arc-* module hand-rolled as a 5-line `{ list: view, get: view, ... }` map. Composes with `overrides` like every other preset.

## No policy engine
- There is no `@classytic/arc/policies`: `permissions/` covers every documented use case. See [[removed]].

## Related
- [[request-scope]] — input to every permission check
- [[auth]] — how scope gets populated
- [[core]] — where `BaseController` wires permissions in
