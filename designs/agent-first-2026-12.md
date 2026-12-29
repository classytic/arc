# Design: arc as the backend an agent gets right first time

**Status**: PROPOSED (2026-12-07). Research note, plan only. Read-only study of arc 2.57.0
(working tree), its consumer `D:/projects/ecom/commerce`, and five reference trees:
vercel-labs UI SDK (`E:/repos/dev/ui/vercel-ui`), Next.js (`E:/repos/dev/web/next.js`, HEAD
`0057522a088`), Fastify, Hono and FastAPI (`E:/work/learning-resources/*`).

**Thesis**: arc already prevents more wrong code at boot than any of the five references.
What it lacks is the loop around that: an agent cannot find the docs for the arc it has
installed, cannot look an error code up, and can still write config that arc silently
ignores. Close those three, then measure.

**Builds on** [proven-boot-and-agent-loop.md](proven-boot-and-agent-loop.md). Its
non-goals still apply here: no docs link on the wire `ErrorContract`, and no runtime typed
client. Item 8 below is narrower than a typed client, and says why.

Paths are relative to each repo root unless absolute.

---

## 1. Where arc already leads

| Lead | Evidence |
|---|---|
| One declaration projects to REST, OpenAPI and MCP, and parity is tested, not assumed | `wiki/mcp.md:178-191`; `tests/integrations/mcp/mcp-execution-parity.test.ts`, `mcp-http-parity.test.ts`, `mcp-tenant-parity.test.ts` |
| The agent skill ships in the npm tarball and is gated on size, wording and real identifiers | `package.json:326-332` (`files`: `skills`, `llms.txt`); `scripts/check-skills.mjs:1-45` (6 KB body, 8 KB reference, 3 KB llms.txt, banned history words, every import checked against `api-surface.json`) |
| A push-style "do not hand-roll" table for agents | `llms.txt:5-29`; `skills/arc/SKILL.md:14-33` |
| Wrong config fails at boot, naming the fix | ungated CRUD is fatal by default (`src/core/defineResource.ts:157`); a custom route without `permissions` throws (`src/core/defineResource/validate.ts:200-209`); a leftover `raw` lists every bad route with a fix (`src/core/validateResourceConfig.ts:539-546`); `writes` plus a controller override refuses (`src/core/defineResource/writeVerbs.ts:70-74,113-116`); boot problems are aggregated with `code` and `fix` (`src/utils/bootError.ts:14-22,50-55`) |
| Wire error codes are catalogued in the contract package and the emit side is tested | `src/utils/errors.ts:14-17`; `D:/projects/packages/repo-core/src/errors/codes.ts:50-140` |
| MCP results carry `structuredContent` (an `ErrorContract` on failure) and tool-name collisions name both sources | `wiki/mcp.md:128,155-162`; `src/integrations/mcp/tool-helpers.ts:147-180` |
| Introspection without booting | `arc describe --json` emits `arc-describe/v1`, with module invariants and their fixes (`src/cli/commands/describe.ts:50-65`) |
| A public API snapshot with stability per subpath | `api-surface.json`; `scripts/check-api-surface.mjs`; in `prepublishOnly` (`package.json:377`) |
| OpenAPI carries arc semantics | `x-arc-permission`, `x-arc-pipeline`, `x-arc-idempotency` (`src/docs/openapi/operations.ts:147-153`) |

None of Fastify, Hono or FastAPI ships agent docs at all; Fastify deliberately gitignores
`AGENTS.md` and `CLAUDE.md` (`fastify/.gitignore:174-179`, `.npmignore:19-23`). Only Next.js
and the UI SDK are ahead, and only on the loop around the framework.

---

## 2. Gap table

| # | Capability | Best at it (file:line) | arc today (file:line) | Agent impact | Effort |
|---|---|---|---|---|---|
| G1 | Reject config keys the framework does not know | UI SDK `malformed()` names the unknown key and says nothing ran: `packages/core/src/page/agent/agent.ts:864-925` | `defineResource` accepts `additionalRoutes`, `onRegister` (both removed, `wiki/removed.md:31-33`) and a typo `permisions` without a word. Verified by a probe against `dist/` on 2026-12-07. Unknown keys are rejected only for write-verb slots (`src/core/validateResourceConfig.ts:131-138`) | high | S |
| G2 | Docs for the installed version inside the package | Next.js copies docs and per-error pages into `dist/docs` and writes `llms.txt` (`packages/next/taskfile.js:101-119`); UI SDK `"files": ["dist","docs"]` (`packages/react/package.json:101-104`), skill says read `node_modules/.../docs/llms.txt` first (`packages/core/skills/ui-sdk/SKILL.md:12-17`) | ships `skills/` and `llms.txt` only (`package.json:326-332`); `wiki/` (the agent-facing concept pages, `CLAUDE.md:11`) and any error reference stay in the repo | high | S |
| G3 | A managed agent block in the consumer app that follows upgrades | Next.js marker block (`packages/create-next-app/helpers/generate-agent-files.ts:8-16`), restored by `next dev` (`packages/next/src/server/lib/start-server.ts:646-650`) | `arc init` writes `CLAUDE.md` once, no markers, no refresh (`src/cli/commands/init/file-writer.ts:190`, `templates/agents.ts:19-21`). It has already drifted: it teaches `fieldRules` for hand-written body schemas (`agents.ts:40`) where the skill teaches `routeInput` (`SKILL.md:21`), and tells the reader to run `npx arc describe` with no entry (`agents.ts:66`), which prints usage and exits 0 having described nothing (`src/cli/commands/describe.ts:631-642`), unlike `introspect`, which throws on the same mistake (`introspect.ts:24-35`) | high | S |
| G4 | Every error code has a reference page, tested in both directions | Fastify: every `FST_ERR_*` must be in `docs/Reference/Errors.md` and nothing documented may be missing from code (`test/internals/errors.test.js:952-1025`) | 57 `arc.*` wire codes in `repo-core/src/errors/codes.ts`; the host docs name 4 of them (`docs/getting-started/responses.mdx`). Boot codes (`ArcBootError`, `ResourceDiagnostic.code`, `src/core/defineResource/diagnostics.ts:30-34`) have no list at all | high | M |
| G5 | One error shape with a fix, at boot | UI SDK fix-it messages (above); arc's own `BootProblem` (`src/utils/bootError.ts:14-22`) | three shapes: `ArcBootError {code, fix}`; `ConfigError {field, message, suggestion}` with no code (`src/core/validateResourceConfig.ts:23-27`); an `Error` with a bolted-on `code` (`src/core/defineResource.ts:170-175`). About 300 `throw new Error(` outside `src/cli` against 22 coded boot throws | high | M |
| G6 | Unsafe defaults made fatal | arc's own `strictPermissions` default (`src/core/defineResource.ts:157`) | `strictSchemas` defaults to `false` (`src/core/defineResource.ts:163`), so `{ body: X }` as an action schema "validates nothing" (`skills/arc/SKILL.md:74`, `llms.txt:42`) unless the host opts in | high | S |
| G7 | Machine-readable deprecations | Next.js codemod registry with a version per entry (`packages/next-codemod/lib/utils.ts:43-165`) | deprecations exist only as prose in `warnDeprecatedConfig` (`src/core/defineResource/deprecations.ts:16-46`). The consumer regex-parses arc's minified `dist` to recover the list (`D:/projects/ecom/commerce/governance/lib/arc-deprecations.mjs:1-31`) | med | S |
| G8 | One introspection answer | Next.js dev MCP `get_routes`, `get_errors` (`packages/next/src/server/mcp/get-or-create-mcp-server.ts:39-75`) | five projections with different fields: `arc describe` (field permissions only, no input schemas: `describe.ts:254-267`), `arc introspect` (text), `buildResourceManifest` (`src/registry/manifest.ts`), `/_resources` (`src/registry/introspectionPlugin.ts`), MCP `arc://schemas` (no permissions, actions or routes: `src/integrations/mcp/schemaResources.ts:44-52,80-86`). They disagree on CRUD: describe honours `disableDefaultRoutes` (`describe.ts:330`), MCP ignores it on purpose (`schemaResources.ts:119`, `resourceToTools.ts:101-103`) | med | M |
| G9 | Coded refusals over MCP | arc's own `toCallToolError` | `denied(reason)` returns plain text, no code, no `structuredContent` (`src/integrations/mcp/guards.ts:64-66`). I found no per-caller filtering of the tool list in `mcpPlugin.ts` / `createMcpServer.ts` | med | S |
| G10 | Handler input typed from its schema | Fastify type providers (`types/type-provider.d.ts:9-18`); Hono accumulates route types (`src/types.ts:2500-2530`) | `parsed(schema, ctx.body)` is an unchecked cast (`src/core/routeInput.ts:114-117`); the agent restates the schema at the call site | med | M |
| G11 | Client types from server definitions | Hono `hc<typeof app>` (`src/client/client.ts:151`, `src/client/types.ts:291-311`) | runtime JSON manifest, no types (`src/registry/manifest.ts:63-80`); arc-next makes the caller restate `TDoc/TCreate/TUpdate` and the path (`D:/projects/classytic/arc-next/src/sdk/resource.ts:75-84`) | med | M |
| G12 | Doc examples that compile and run | FastAPI: every snippet is a file in `docs_src/`, each with a test in `tests/test_tutorial/` (e.g. `test_first_steps/test_tutorial001_tutorial002_tutorial003.py:8-18`) | `check:docs-imports` checks only that imported names exist, and is in no gate (`package.json:341` vs `prepublishOnly` at `:377`) | med | M |
| G13 | Measured agent outcomes | UI SDK benchmark: 2 tool calls and 21.8k tokens against 17 calls and 293.8k (`benchmarks/agent/README.md:28-33`); Next.js `evals/` | `bench/` measures cold start only; the prior design asked for an agent measure and none exists (`proven-boot-and-agent-loop.md`, Conformance) | med | M |
| G14 | Doctor checks the project, not only the machine | Next.js `get_errors` includes invalid-config warnings with no browser attached (`tools/get-errors.ts:37`) | `arc doctor` checks Node, deps, tsconfig, env vars and two source regexes (`src/cli/commands/doctor.ts:154-263`); text only, no `--json` (`:270-291`); never loads resources | med | M |
| G15 | Agent docs free of history | UI SDK comment budget, 3 lines (`scripts/check-comments.mjs:1-8,64`) | `check-skills` bans version tags in `skills/` only; `wiki/mcp.md` carries `(2.16)`, `(2.17.0)`, `(2.20)`, `(2.22)`, `(2.23)`; `wiki/gotchas.md` numbers two entries 18; `wiki/removed.md` was last updated 2026-07-22 and lacks the 2.31 `raw` removal and the 2.53 deprecations; `arc-ai.md` at the root is a review prompt for another package | low | S |

---

## 3. Ranked plan (10 items)

Ordering rule: prevent wrong code, then make errors recoverable, then add surface.

### 1. Unknown and removed config keys fail at define time, from one table

- **Shape**: one `as const` table `RESOURCE_CONFIG_KEYS` plus `REMOVED_CONFIG_KEYS: { key, removedIn, replacement }[]` in `src/core/defineResource/`. `defineResource` collects every unknown key into one `ArcBootError` (code `config-unknown-key`, or `config-removed-key` with the replacement as `fix`), with a nearest-match suggestion: `permisions` → "did you mean `permissions`?". The same check applies to `routes[i]` and `actions.x`.
- **Why first**: this is the consumer's `dead-arc-apis` rule (`commerce/AGENTS.md`) made unnecessary. TypeScript's excess-property check misses a spread object or a variable, plain JS, and a resource built by a dependency. That is the same blind spot `raw` had (`commerce/AGENTS.md`, `arc-route-handler-field`).
- **Proof**: a test that feeds `additionalRoutes`, `onRegister`, `permisions` and a route-level `raw`, and asserts one error listing all four, each with a fix. A second test asserts every row of `wiki/removed.md` appears in `REMOVED_CONFIG_KEYS`.
- **Breaking**: yes for a config that carries junk. Mark it minor with `ARC_STRICT_CONFIG=false` as the downgrade, as `strictPermissions` did.

### 2. `strictSchemas` on by default

- **Shape**: `resolvedConfig.strictSchemas ?? readEnv(...).bool("ARC_STRICT_SCHEMAS", true)` (`src/core/defineResource.ts:163`). Delete the gotcha from `SKILL.md:74` and `llms.txt:42`: it stops being something to remember.
- **Proof**: the existing schema-slot diagnostics test, flipped so the default case throws. Run the `tests/integrations/mcp/` suite as well, since action schemas register there as `z.strictObject` (`wiki/mcp.md:130`).
- **Breaking**: yes, marked minor; env downgrade as above.

### 3. An error reference: codes, fixes and anchors, shipped and tested both ways

- **Shape**: one catalog `src/errors/catalog.ts` with entries `{ code, kind: 'wire' | 'boot' | 'diagnostic', status?, when, fix }`. It covers the 57 `arc.*` wire codes (re-using repo-core's constants), every `BootProblem.code`, and every `ResourceDiagnostic.code`. A build step renders `dist/agent-docs/errors.md` with one anchor per code. Boot and dev-log messages end with `docs: node_modules/@classytic/arc/dist/agent-docs/errors.md#<code>`, a local path for the installed version. Nothing is added to the wire `ErrorContract`, which respects the earlier non-goal.
- **Proof**: Fastify's two-way test (`errors.test.js:952-1025`). Every code emitted in `src/` is in the catalog, and every catalog code is emitted somewhere. A ratchet on plain `throw new Error(` outside `src/cli`: the count may only fall. `ConfigError` gains a `code` and becomes a `BootProblem`, so G5 collapses to one shape.
- **Breaking**: no on the wire. Boot error text changes, and messages are API contract (`AGENTS.md:47`), so mark it minor.

### 4. Ship the agent docs for the installed version, plus a managed block in consumer apps

- **Shape**:
  - Add `dist/agent-docs/` to `files`: the `wiki/` pages, `errors.md` from item 3, and a generated `dist/agent-docs/llms.txt` index of `- [title](path): summary`, using Next.js's `renderDocIndex` shape (`taskfile-docs.js:190-225`). The `check-skills` byte budgets cover them.
  - `arc init` writes `AGENTS.md`, with `CLAUDE.md` as `@AGENTS.md`. The arc rules sit between `<!-- BEGIN:arc-agent-rules -->` and `<!-- END:arc-agent-rules -->`, and the block points at `node_modules/@classytic/arc/dist/agent-docs/llms.txt` and the skill.
  - A new `arc agents-md` command, also run by `arc doctor --fix`, rewrites only that block after an upgrade, byte-identical to the template.
  - The block text comes from `llms.txt`, so it cannot drift from the skill, as `agents.ts:40,44,66` already has.
- **Proof**: a scaffold test that builds the block twice and expects byte equality. `check-skills` runs over the template string (`check-removed-route-api.mjs:9-14` shows templates rot exactly here). `npm pack --dry-run` lists `dist/agent-docs/llms.txt`.
- **Breaking**: no.

### 5. `arc doctor` loads the entry and checks arc's known pitfalls, with `--json`

- **Shape**: `arc doctor [entry] [--json]`. With an entry it reuses `loadResourcesFromEntry` (as `describe` does; it never boots) and adds coded checks, each linking to an item-3 anchor:
  - deprecated spellings in use, read from the item-7 table;
  - a `rawHandler` route that is not a stream, file, webhook or redirect (rawHandler dominance: 99 and 82 routes in two consumers, `proven-boot-and-agent-loop.md`);
  - a function `handler` route with no `routeInput`;
  - `strictSchemas: false` or `strictPermissions: false` set explicitly;
  - a mutating custom route or action with no `idempotency` config (info);
  - `trustProxy` and readiness (existing).
- **Output**: `--json` emits `{ checks: [{ code, status, resource?, route?, message, fix }] }`. Exit 1 on any `fail`.
- **Proof**: one fixture per check. Each check is falsified by a fixture that must pass it. A test asserts the scan saw at least one resource, so an empty entry cannot pass.
- **Breaking**: no.

### 6. One introspection projection that every surface derives from

- **Shape**: `arc-describe/v2` (the `$schema` bump marks the shape change) becomes the single projection. It adds JSON Schema input for create, update, actions and routes (the same `buildInputSchema` MCP uses, `wiki/mcp.md:140`), permissions per operation, idempotency, error codes per operation, and a `transports: { http, mcp }` flag per operation. The `crud: false` HTTP/MCP split (`resourceToTools.ts:101-103`) then reads as data, not as a surprise. Then:
  - `arc://schemas` and `arc://schemas/{name}` return that projection, filtered by the same hidden and `systemManaged` rules (`schemaResources.ts:99-112`);
  - `buildResourceManifest` and `/_resources` become views of it;
  - `arc introspect` becomes `arc describe --text`, and the old command name stays as an alias.
- **Proof**: a parity test. For a fixture resource with presets, actions, routes and aggregations, each projection is a subset of `describe`, and the MCP `tools/list` names equal the operations marked `mcp: true`.
- **Breaking**: `arc-describe/v2` is a new schema version; `v1` consumers pin. Mark it minor.

### 7. Machine-readable deprecations and removals

- **Shape**: export `ARC_DEPRECATIONS` and `ARC_REMOVALS` (`{ key, scope: 'resource' | 'route' | 'preset', since, removeIn, replacement }[]`) from a new type-free subpath `@classytic/arc/meta`, and write the same data to `dist/agent-docs/deprecations.json`. `warnDeprecatedConfig` and item 1 read from it.
- **Proof**: a test that every `warnDeprecated(` call site in `src/` names a key in the table. The consumer replaces `governance/lib/arc-deprecations.mjs`'s dist regex with one import.
- **Breaking**: no.

### 8. Types flow from the declaration: handler input and resource inference (type-only)

- **Shape**:
  - `defineRoute({ method, path, permissions, input: { body, querystring, params }, handler(ctx) })`. `ctx.body`, `ctx.query` and `ctx.params` are typed as `z.output` of the slots. It returns the same runtime object as `routeInput` plus a function `handler`, the form already decided in `proven-boot-and-agent-loop.md` (Decisions 1).
  - Export `InferResource<typeof r>` = `{ name, path, doc, create, update, actions: { [k]: { input, requiresId } } }`, so arc-next's `defineSdkResource` takes one type argument instead of three restated generics and a path string.
- **Why not a Hono client**: see section 4.
- **Proof**: `tests/types/` `expectTypeOf` cases: the body type follows the schema, and an action without an id has no `id` parameter. A tsc timing guard on a 100-resource fixture, in the spirit of Hono's `perf-measures/type-check/client.ts`.
- **Breaking**: no (additive).

### 9. Coded MCP refusals and caller-aware discovery

- **Shape**:
  - `denied()` returns `toCallToolError({ code: 'arc.forbidden' | 'arc.unauthorized', ... })`, so an agent tells "sign in" from "wrong role" by `code`, not by parsing prose (`guards.ts:64-66`).
  - `arc://schemas/{name}` adds `callable: { list: true, create: { requiresRoles: [...] } }`, evaluated statically from the permission description for the current `AuthInfo`.
  - No new tools: discovery stays a pulled resource, so `tools/list` does not grow.
- **Proof**: an MCP test that a denied custom tool carries `structuredContent.code`, and a test that `callable` matches the actual call outcome for an anonymous, a member and an admin caller.
- **Breaking**: the text of a custom-tool denial changes. Mark it minor.

### 10. Measure it: a small agent eval, outside the release gate

- **Shape**: `evals/` with about 8 fixed tasks:
  - add a soft-deleted resource with admin-only writes;
  - add a custom route with a body;
  - add an action with no payload;
  - make one HTTP-only and one MCP-only operation;
  - fix a boot failure from its message alone;
  - recover from a 422 `arc.idempotency_key_reused`;
  - write a test with `createTestApp`;
  - upgrade across one deprecation.

  Each task is graded by `tsc`, the task's own vitest and `arc doctor --json`. Record tokens, tool calls and first-pass rate per release, as UI SDK reports them (`benchmarks/agent/README.md:28-33`).
- **Proof**: the numbers. Items 1 to 9 are kept or reverted by whether these move.
- **Breaking**: no.

Housekeeping that rides along with item 4 (S, no ranking slot):
- Extend `check-skills` BANNED to `wiki/`.
- Renumber `wiki/gotchas.md`.
- Bring `wiki/removed.md` up to date, or generate it from item 7.
- Move `arc-ai.md` out of the arc root: it is `designs/reviews/arc-ai-release-plan-review.md`.
- Wire `check:docs-imports` into `lint`.

---

## 4. What not to do, and why

- **No Hono-style runtime RPC client.** Hono gets route types by chaining methods (`src/types.ts:144,162`); arc's resources are config objects, so the same result needs a type-level fold over the whole registry. Hono itself has to measure type-check time for this (`perf-measures/type-check/client.ts`). arc-next already owns the runtime client. Item 8's type-only `InferResource` gives the agent the shape at no runtime cost.
- **No docs URL on the wire `ErrorContract`.** It is a wire change for every client, and URLs rot (`AGENTS.md:106`). Put the local, version-matched path in boot and log text (item 3).
- **No numeric or generated error-code file.** Next.js removed `errors.json` and its SWC code assigner in commit `d7aa66c3459` because the generated file caused merge conflicts. arc's named codes in repo-core are already better; document them, don't renumber them.
- **Don't ship the host `docs/` site (`.mdx`) in the tarball.** It is written for humans and sized for a website. Ship the agent-shaped pages (wiki, error reference, skill) under byte budgets, as UI SDK does with per-page Markdown and a `core.md` that agents are told to search, not read (`SKILL.md:16`).
- **No more default MCP tools** (an "introspect everything" or "explain error" tool). Every tool costs tokens in every `tools/list`. Discovery belongs in pulled MCP resources (item 9) and the CLI (items 5 and 6).
- **No in-page agent API in the UI SDK's style** (`snapshot`/`query`/`act`). For a backend, MCP already is that API.
- **No domain linting in `arc doctor`.** Branch scoping, money guards and VAT rules belong in the consumer's governance (`commerce/governance/rules.json`). Doctor checks only what an arc config can state.
- **No codemods yet.** Deprecation windows are one minor, and a coded boot error with an exact `fix` line is cheaper for an agent to act on than a jscodeshift dependency. Revisit if item 10 shows upgrades failing.
- **Don't rewrite the agent block at app boot.** Next.js does it in `next dev`; arc has no dev server, and production boot must not write files. Use the CLI (item 4).
- **No second introspection format.** Item 6 merges the five that exist; adding a sixth "agent" view would repeat the drift that G8 records.
