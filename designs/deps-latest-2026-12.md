# Dependencies at latest: versions, deprecated APIs, peer ranges

Scope: every entry in `package.json` (`dependencies`, `devDependencies`, `peerDependencies`, `peerDependenciesMeta`, `engines`), checked against the npm registry and, for `@classytic/*`, against the local source. Installed = `node_modules/<pkg>/package.json`. Package manager: npm (`package-lock.json`).

Verdict: arc is close to current. No dependency is a major behind except `@fastify/static` (10 → 11, a no-op for arc) and `@electric-sql/pglite` (0.5 → 0.6, dev only). The work that matters is in the peer ranges and in a few spots where an installed dependency has moved and arc has not.

## 1. Version tables

Effort: S = bump only, M = bump + small code change, L = API migration.

### Runtime `dependencies`

| package | range | installed | latest | breaking? | what arc must change | effort |
|---|---|---|---|---|---|---|
| `@fastify/ajv-compiler` | ^4.0.0 | 4.0.7 | 4.0.9 | no | Raise the range to `^4.0.9`. 4.0.8 types `AjvCompile` as `(routeDefinition: RouteDefinition) => …` with `httpPart`, so the local `RouteSchemaDef` / `RouteCompile` shims and three `as unknown as` casts in `src/core/routeValidator.ts:94,107,119` can go. 4.0.9 adds `mode`, `plugins` and `onCreate` to the pool key (arc's two pools differ only in `customOptions`, so they were already keyed apart). Fastify 5.12.8 itself depends on `^4.0.5`. | M |
| `fastify-plugin` | ^6.0.0 | 6.0.1 | 6.0.1 | no | none | - |
| `qs` | ^6.16.0 | 6.17.1 | 6.17.1 | no | none | - |
| `secure-json-parse` | ^4.1.0 | 4.1.1 | 4.1.1 | no | none | - |

### Fastify plugins (optional peers + devDependencies)

| package | dev range | installed | latest | breaking? | what arc must change | effort |
|---|---|---|---|---|---|---|
| `fastify` | ^5.12.8 | 5.12.8 | 5.12.8 (`next` 6.0.0-alpha.6) | no | none now; see section 4 for the peer range | - |
| `@fastify/cors` | ^11.4.0 | 11.4.0 | 11.4.3 | no | none. Fixes: a Vary-parser fix, origin resolution skipped on routes with cors disabled, dynamic wildcard origin arrays | S |
| `@fastify/helmet` | ^13.2.0 | 13.2.0 | 13.2.1 | no | none (types fix for `contentSecurityPolicy` on the ESM default export) | S |
| `@fastify/jwt` | ^10.2.7 | 10.2.7 | 10.2.9 | no | none. 10.2.8 rejects empty bearer tokens | S |
| `@fastify/multipart` | ^10.1.7 | 10.1.7 | 10.1.9 | no | none. 10.1.8 sanitizes the temp-file extension; 10.1.9 is a security fix (merged from a private fork). Raise the peer floor (section 4) | S |
| `@fastify/rate-limit` | ^11.2.2 | 11.2.2 | 11.3.0 | no (security fix) | 11.3.0 adds `{ refund: true }` over a new store method `decr`; 11.1 added `{ increment: false }` over `read`. Arc's `FallbackStore` (`src/factory/security/rateLimitStore.ts:298`) implements only `incr` and `child`, so a host calling `fastify.rateLimit({ refund: true })` or `{ increment: false }` on an app with a shared store gets "store does not implement `decr`/`read`". Implement `read` and `decr` on `FallbackStore` (forward to the primary when it has them, else the memory window; same outage switch as `incr`), and on `MemoryWindows` | M |
| `@fastify/sensible` | ^6.0.7 | 6.0.7 | 6.0.8 | no | none (rejects invalid cache-control times) | S |
| `@fastify/static` | ^10.1.8 | 10.1.8 | 11.0.0 | yes: `dotfiles` defaults to `'ignore'` | none in code: `src/factory/assets.ts:156` already sets `dotfiles: "deny"` explicitly. Bump the devDependency to `^11.0.0` and widen the peer to cover both majors | S |
| `@fastify/type-provider-typebox` | ^6.3.0 | 6.3.0 | 6.3.0 | no | none; its own peer is `typebox ^1.1.14` (see section 4) | - |
| `@fastify/under-pressure` | ^9.2.1 | 9.2.1 | 9.2.2 | no | none (async `pressureHandler` return values) | S |
| `@fastify/websocket` | ^11.3.6 | 11.3.6 | 11.3.8 | no | none (upgrade-listener leak with custom `preClose`; `injectWS` version header) | S |
| `fastify-raw-body` | ^6.0.3 | 6.0.3 | 6.0.3 | no | none | - |

### Data, auth, validation (optional peers + devDependencies)

| package | dev range | installed | latest | breaking? | what arc must change | effort |
|---|---|---|---|---|---|---|
| `zod` | ^4.6.7 | 4.6.7 | 4.6.7 | no | deprecated aliases, see section 2 | M |
| `typebox` | ^1.4.3 | 1.4.3 | 1.4.8 | no | none | S |
| `better-auth` | ^1.7.18 | 1.7.18 | 1.7.29 (`beta` 1.8.0-beta.12) | no | **The dev tree is invalid today**: local `@classytic/mongokit` and `@classytic/sqlitekit` require `better-auth >=1.7.29` (`npm ls` reports `invalid`). Bump to `^1.7.29` together with `@better-auth/mongo-adapter` and `@better-auth/drizzle-adapter`. 1.7.19–1.7.29 are bug fixes (OTP resend races, `verification.create.before` honoured, `oneTap({ disableSignUp })`, CORS expose headers on errors) | S |
| `@better-auth/mongo-adapter` / `@better-auth/drizzle-adapter` | ^1.7.18 | 1.7.18 | 1.7.29 | no | bump with better-auth | S |
| `mongodb` | ~7.8.0 | 7.8.0 | 7.10.0 | no | mongoose 9.13 pins `mongodb ~7.9`, so the tree carries two drivers (7.8.0 top level, 7.9.1 under mongoose; bson dedupes at 7.3.3). Set `~7.9.0` to dedupe with mongoose, or `^7.10.0` if driver features are wanted and accept the second copy | S |
| `mongoose` | ^9.12.0 | 9.13.1 | 9.13.2 | no | raise the range floor to `^9.13.2` (the installed version is already 9.13) | S |
| `mongodb-memory-server` | ^11.3.0 | 11.3.0 | 11.4.0 | no | none | S |
| `ioredis` | ^6.0.0 | 6.0.0 | 6.1.1 | no | none required. 6.1 adds maintenance-notification handoffs, sharded-subscriber health checks and many reconnect / `SELECT` fixes; worth testing the Redis transports against it | S |
| `bullmq` | ^6.7.2 | 6.7.2 | 6.7.13 | no | none | S |
| `jose` | ^6.2.15 | 6.2.15 | 6.3.0 | no | none | S |
| `h3-js` | ^4.5.0 | 4.5.0 | 4.5.0 | no | none | - |
| `@modelcontextprotocol/{server,client,node}` | ^2.4.0 / ^2.1.2 | latest | 2.4.0 / 2.1.2 | no | none (`server` depends on its own `zod ^4.2.0`) | - |
| `@classytic/streamline` | >=2.12.0 | 2.12.0 | 2.12.0 (local 2.12.0) | no | none | - |

### OpenTelemetry (optional peers; devDependencies pinned exactly)

| package | pinned | latest | what arc must change | effort |
|---|---|---|---|---|
| `@opentelemetry/api` | 1.10.0 | 1.10.0 | none | - |
| `@opentelemetry/{context-async-hooks,core,resources,sdk-trace}` | 3.1.1 | 3.1.2 | bump the pins together. `@opentelemetry/core` is a peer (`src/plugins/tracing.ts:110`) but not a devDependency, so the W3C propagator path is never installed in the suite: add it | S |
| `@opentelemetry/{exporter-trace-otlp-http,instrumentation-http}` | 0.301.2 | 0.302.0 | bump together | S |
| `@opentelemetry/instrumentation-mongodb` | 0.78.0 | 0.79.1 | bump | S |
| `@opentelemetry/auto-instrumentations-node` | 0.83.1 | 0.84.1 | bump | S |
| `@opentelemetry/semantic-conventions` | 1.45.0 | 1.45.0 | none | - |

### Tooling (devDependencies)

| package | range | installed | latest | what arc must change | effort |
|---|---|---|---|---|---|
| `typescript` | ~7.0.2 | 7.0.2 | 7.0.2 (`rc` 7.1.1-rc) | none; 7.1 is not GA | - |
| `@biomejs/biome` | ^2.6.4 | 2.6.4 | 2.6.10 | bump, then `npx biome migrate --write` so `biome.json` `$schema` (pinned to 2.6.4) follows | S |
| `knip` | ^6.44.1 | 6.44.1 | 6.53.0 | bump; knip is clean today (exit 0) | S |
| `tsdown` | ^0.23.4 | 0.23.5 | 0.23.8 | bump; config already on `deps.neverBundle` / `onlyBundle: []` | S |
| `vitest` / `@vitest/coverage-v8` | ^5.1.0 | 5.1.0 | 5.1.2 | bump together | S |
| `@types/node` | ^26.6.6 | 26.6.6 | 26.6.11 | see section 4: types newer than `engines.node` hide APIs the floor lacks | S |
| `@arethetypeswrong/cli`, `publint`, `@types/qs`, `ajv`, `drizzle-orm`, `jsonwebtoken` | - | latest | latest | none | - |
| `fast-check` | ^4.10.2 | 4.10.2 | 4.11.0 | bump | S |
| `better-sqlite3` | ^13.0.3 | 13.0.3 | 13.2.0 | bump | S |
| `@electric-sql/pglite` | ^0.5.15 | 0.5.15 | 0.6.1 | 0.6.0 is PostgreSQL 19 (new data format); used only by `tests/adapters/pgkit-arc-dx-e2e.test.ts` with an in-memory database, so a bump is safe | S |
| `ws` | ^8.22.1 | 8.22.1 | 8.23.1 | bump | S |
| `dotenv` | ^18.0.9 | 18.0.9 | 18.0.10 | remove, see section 3 | S |

### `@classytic/*` (local source is the reference)

| package | arc peer | arc dev | installed in arc | npm | local source |
|---|---|---|---|---|---|
| `@classytic/primitives` | >=0.38.0 | >=0.40.0 | 0.40.0 (synced, includes Unreleased) | 0.39.0 | 0.40.0 + Unreleased |
| `@classytic/repo-core` | >=0.40.0 | >=0.40.0 | 0.40.0 (synced, includes Unreleased) | 0.40.0 | 0.40.0 + Unreleased |
| `@classytic/mongokit` | - | >=3.48.0 | 3.48.0 | 3.48.0 | 3.48.0 + Unreleased (breaking `QueryParser` default `maxLimit` 100) |
| `@classytic/sqlitekit` / `pgkit` / `gitkit` / `dev-tools` | - | >= local | local | local | local |

**arc's `src/` already calls APIs that exist only in the Unreleased sections**, so the declared peer floors are false today:

- `isDevelopmentOrTestEnv` from `@classytic/primitives/environment`: `src/auth/sessionManager.ts:38`, `src/factory/registerAuth.ts:8`, `src/integrations/mcp/tool-helpers.ts:9`, `src/plugins/errorHandler.ts:27`. Not in primitives 0.38, 0.39 (npm latest) or the 0.40.0 changelog entry.
- `OutboxStore.discard` (primitives Unreleased): `src/outbox-admin/module.ts:385`.
- `@classytic/repo-core/identity-map` (repo-core Unreleased): `src/context/identityMap.ts:13`. Not in the published 0.40.0 exports.
- `ARC_ERROR_CODES.RATE_LIMIT_UNAVAILABLE` (repo-core Unreleased): `src/factory/security/rateLimitStore.ts:118`.

A host on the declared floors gets a missing-export error at import. The floors must name the next releases of both packages (section 4), and arc cannot publish before they do.

## 2. Deprecated APIs arc still uses

| dependency | deprecated | where | replacement |
|---|---|---|---|
| zod 4 | `z.ZodTypeAny` (`/** @deprecated Use z.ZodType (without generics) instead. */`, `zod/v4/classic/compat`) | 42 sites: `src/core/defineAction.ts:32,33,74`; `src/core/schemaIRZod.ts:29,31,49`; `src/integrations/mcp/action-tools.ts:72`; `aggregation-tools.ts:201,218`; `definePrompt.ts:34,48`; `defineTool.ts:44,52,66`; `fieldRulesToZod.ts:7,81,96,99,130,135,146,171,207,256,267`; `input-schema.ts:47,85`; `jsonSchemaToZod.ts:74,79,104,184,194,198,213,231,238`; `realtimeBridge.ts:185`; `resourceToTools.ts:443`; `route-input-schema.ts:69,90`; `types.ts:126,134` | `z.ZodType` |
| zod 4 | string-format methods `.email()`, `.uuid()`, `.url()` on `z.string()` | `src/integrations/mcp/jsonSchemaToZod.ts:225-227` | `z.email()`, `z.uuid()`, `z.url()` (top-level format schemas) |
| zod 4 (library-author guide) | public types written against Zod Classic: `defineAction<TSchema extends z.ZodTypeAny>`, `InputSchema = z.ZodType`, `parsed<S extends z.ZodType>`, MCP `defineTool` / `definePrompt` shapes | `src/core/defineAction.ts:20`, `src/core/routeInput.ts:17,23,115`, `src/integrations/mcp/{defineTool,definePrompt,aiSdkBridge,types}.ts` | Accept `z4.$ZodType` from `zod/v4/core` and parse with `z4.safeParse(schema, v)`, so a host on Zod Mini type-checks. Arc's own schema builders (`fieldRulesToZod`, `schemaIRZod`, `jsonSchemaToZod`) may keep Classic. The MCP SDK depends on Classic, so do the public entry points first and keep the MCP internals as they are |
| fastify 5.12 | none found | `disableRequestLogging`, `requestIdLogLabel`, top-level router options (FSTDEP022-025): not used; `routerOptions.maxParamLength` and `querystringParser` are already under `routerOptions` (`src/factory/createApp.ts:423`); `reply.elapsedTime` already used (`src/plugins/health.ts:385`, `src/plugins/metrics.ts:281`) | - |
| fastify 6 (alpha, for readiness) | `allowErrorHandlerOverride` default flips to `false`; `FastifyLoggerInstance`, `FastifyPlugin`, `FastifyRequestContext` types removed; undeclared response content types fail closed | arc sets `allowErrorHandlerOverride: true` explicitly (`createApp.ts:422`) and uses none of the removed types | nothing to do before 6.0 GA |
| `@fastify/ajv-compiler` 4.0.8 | the hand-written route-definition type | `src/core/routeValidator.ts:73-81,94,107,119` | the package's own `RouteDefinition` / `ValidatorFactory` types |
| fastify-plugin | metadata inconsistency, not a deprecation | `src/registry/introspectionPlugin.ts:105` declares no `fastify` range (the other 36 plugins declare `"5.x"`) | add `fastify: "5.x"` |

## 3. Code a newer built-in removes

| hand-written | built-in | where | note |
|---|---|---|---|
| `contentType.includes("multipart/form-data")` | `request.mediaType` (fastify 5.x, inside the 5.12.8 floor) | `src/middleware/multipartBody.ts:193`, `src/utils/webRequest.ts:81` | exact essence match, no substring false positives |
| `RouteSchemaDef` interface and three casts | `@fastify/ajv-compiler` 4.0.8 types | `src/core/routeValidator.ts:73-81,94,107,119` | lowers the `casts-unknown-as` count |
| `dotenv` in the scaffold | `process.loadEnvFile(path)` (Node >= 21.7; arc requires 22) | `src/cli/commands/init/templates/app.ts:242,275`; `SCAFFOLD_DEP_VERSIONS.core.dotenv` in `src/cli/commands/init/dependency-plan.ts:45`; `tests/cli/env-loader-template.test.ts:59-61` | same precedence as `override: false`: existing env wins. arc's own tests already use it (`tests/_helpers/load-env.ts`), so the `dotenv` devDependency then has no importer and goes |
| `jsonwebtoken` in one test | `jose` (already a devDependency) or the app's `fastify.jwt.sign` | `tests/auth/token-extractor.test.ts:9` | drops a devDependency |
| `bcryptjs` in the JWT scaffold | `node:crypto` `scrypt` | `src/cli/commands/init/templates/user.ts:125` | optional; removes a dependency and `@types/bcryptjs` from every JWT scaffold |
| `jsonSchemaToZod.ts` (243 lines) | `z.fromJSONSchema()` | `src/integrations/mcp/jsonSchemaToZod.ts` | **Do not adopt yet**: Zod marks it experimental, and arc's converter is deliberately lenient (`$ref` becomes `unknown`, `oneOf` takes the first viable branch, `null` is skipped). Revisit when it is stable |
| `disconnectSignal(reply)` | `request.signal` (fastify 5) | `src/utils/webRequest.ts:56` | **Do not replace without a test**: fastify aborts `request.signal` on the request stream's `close`, which can fire once the body is consumed; arc's version listens on the response and aborts only when it did not end, which is the "client went away" meaning |
| none (new capability) | `handlerTimeout` server and route option (fastify 5.10+) | `createApp` options | optional pass-through like `requestTimeout`; arc has no per-handler timeout today |
| none (performance) | `z.compile(schema)` (Zod 4.5) | `src/core/routeInput.ts:78`, `src/events/defineEvent.ts:338`, `src/integrations/mcp/realtimeBridge.ts:168` | 3-9x faster parse for object schemas parsed on every request; compile once at definition time. Measure with `bench:http` first |

Dependencies arc no longer needs: knip reports none (exit 0). After section 3, `dotenv` and `jsonwebtoken` leave devDependencies.

## 4. Peer ranges

Guidance applied: Zod's library-authors guide (`zod` in peers and devDependencies, a range bounded by the major, `^4.x`); Fastify's plugin guidance (a plugin declares the Fastify major it supports, `fastify-plugin` enforces it at register time).

| peer | now | proposed | why |
|---|---|---|---|
| `fastify` | `>=5.12.8` | `^5.12.8` | Every arc plugin declares `fastify: "5.x"` to `fastify-plugin`, so on fastify 6 (already at `6.0.0-alpha.6` on `next`) npm installs cleanly and arc then throws at register. The peer range should say what the plugin metadata says |
| `zod` | `>=4.6.7` | `^4.6.7` | the guide's form; `>=` also accepts an untested Zod 5 |
| `@fastify/cors`, `helmet`, `jwt`, `sensible`, `under-pressure`, `websocket`, `type-provider-typebox` | `>=N.0.0` | `^N.0.0` | bounded by the tested major |
| `@fastify/multipart` | `>=10.0.0` | `^10.1.9` | security fix in 10.1.9; arc's files-upload preset parses through it |
| `@fastify/rate-limit` | `>=11.0.0` | `^11.0.0` | keep the floor if `FallbackStore` forwards `read`/`decr` only when the primary has them. Raising the floor to 11.3.0 would force an install in `spine` (11.2.1) |
| `@fastify/static` | `>=10.0.0` | `^10.0.0 \|\| ^11.0.0` | both majors work because arc sets `dotfiles` explicitly; test 11 as dev |
| `typebox` | `>=1.0.0` | `^1.1.14` | `@fastify/type-provider-typebox` 6.3 (also a peer) requires `typebox ^1.1.14`, so arc's floor is below its co-peer's |
| `ioredis` | `>=6.0.0` | `^6.0.0` | bounded by major |
| `better-auth` | `>=1.7.18` | `^1.7.18` | arc's own code needs nothing newer; the devDependency moves to `^1.7.29` for the kits. The `^` admits 1.8 (a minor) when it ships |
| `bullmq`, `jose`, `h3-js`, `fastify-raw-body`, `pino-pretty` | `>=N` | `^N` | bounded by major |
| `@opentelemetry/*` | `>=` | unchanged | OTel 0.x experimental packages move in lockstep; `>=` with the exact dev pins is deliberate |
| `@classytic/primitives` | `>=0.38.0` | `>=0.41.0` (the next release) | section 1: `src/` already imports Unreleased APIs |
| `@classytic/repo-core` | `>=0.40.0` | `>=0.41.0` (the next release) | section 1 |
| `@classytic/streamline` | `>=2.12.0` | unchanged | - |
| **add** `vitest` (optional) | - | `^5.0.0` | `./testing` imports it statically (`src/testing/assertions.ts:24`, `mocks.ts:10`, `HttpTestHarness.ts:36`, the contract suites); undeclared, pnpm strict hosts cannot resolve it |
| **add** `mongoose` (optional) | - | `^9.0.0` | `./testing` imports it lazily (`src/testing/testApp.ts:86`, `bootModuleApp.ts:177`) and must share the host's instance |
| **add** `mongodb-memory-server` (optional) | - | `^11.0.0` | `./testing` imports it lazily (`testApp.ts:59`, `bootModuleApp.ts:152`) |

Other hygiene:

- **Runtime vs peer**: correct today. `fastify-plugin`, `@fastify/ajv-compiler`, `qs` and `secure-json-parse` are internal helpers and stay runtime dependencies (`@fastify/ajv-compiler` is also a fastify dependency, so it dedupes). Nothing in `dependencies` should be a peer, and no peer should be a dependency.
- **Tested at the floor**: `check:peer-skew` proves only that the devDependency is at or above each floor; nothing runs the floors. Add a CI job that installs the floors (`npm i --no-save fastify@5.12.8 zod@4.6.7 typebox@1.1.14 …`) and runs `test:fast` + `test:contract`, beside the existing latest run.
- **`engines.node` `>=22`**: matches the code. `src/` uses nothing newer than Node 22 (no `using`, `RegExp.escape`, `URLPattern`, `Error.isError`, `node:sqlite`); `tsdown` targets `node22`, `tsconfig` targets ES2024. But `@types/node` is `^26`, so `tsc` accepts Node 24/26-only APIs that would break on the floor: pin `@types/node` to `^22` (the scaffold already does, `dependency-plan.ts:93`). CI tests Node 22 and 24; add 26 (current LTS line).
- **Scaffold drift**: the static table in `src/cli/commands/init/dependency-plan.ts:29-102` names `@fastify/rate-limit ^10.3.0` (arc peers on 11), `fastify ^5.8.5` (floor 5.12.8), `vitest ^4.1.7` (5.1), `dotenv ^17` and `@classytic/* ^0.21.0`. The runtime overlay from arc's own `package.json` corrects arc's peers, but `vitest`, `dotenv`, `mongodb`, `mongoose` and the dev tools come only from the table. Refresh it with the upgrade.

## 5. Upgrade plan (Phase B, in order)

Each group: install with npm, then `npm run typecheck`, `npm test`, `npm run lint`, `check:boundaries`, `npx knip`, `check:skills`, `build`, `check:api-surface`, `check:peer-skew`, `check:package`.

1. **Tooling patches**: `@biomejs/biome@^2.6.10` (+ `biome migrate --write`), `knip@^6.53.0`, `tsdown@^0.23.8`, `vitest@^5.1.2`, `@vitest/coverage-v8@^5.1.2`, `fast-check@^4.11.0`, `ws@^8.23.1`, `better-sqlite3@^13.2.0`, `mongodb-memory-server@^11.4.0`, `@electric-sql/pglite@^0.6.1`. Decide `@types/node@^22` here (it may surface a type error where `src` leans on a newer Node API).
2. **Fastify family**: `@fastify/ajv-compiler@^4.0.9` (runtime) and drop the shims in `routeValidator.ts`; `@fastify/cors@^11.4.3`, `helmet@^13.2.1`, `jwt@^10.2.9`, `multipart@^10.1.9`, `rate-limit@^11.3.0`, `sensible@^6.0.8`, `static@^11.0.0`, `under-pressure@^9.2.2`, `websocket@^11.3.8`. Then `FallbackStore.read` / `decr` with tests for `{ increment: false }` and `{ refund: true }` over a shared store; the existing `storeFallback` tests stay green.
3. **Data and auth**: `better-auth`, `@better-auth/mongo-adapter`, `@better-auth/drizzle-adapter` `@^1.7.29` (clears the invalid tree); `mongodb@~7.9.0`; `mongoose@^9.13.2`; `ioredis@^6.1.1`; `bullmq@^6.7.13`; `jose@^6.3.0`; `typebox@^1.4.8`.
4. **OpenTelemetry** in lockstep: 3.1.2 / 0.302.0 / 0.79.1 / 0.84.1; add `@opentelemetry/core@3.1.2`.
5. **Code**: `z.ZodTypeAny` → `z.ZodType`; top-level string formats in `jsonSchemaToZod.ts`; `request.mediaType`; `introspectionPlugin` fastify range; scaffold `dotenv` → `process.loadEnvFile`, drop `dotenv` and `jsonwebtoken` devDependencies; refresh the scaffold table.
6. **Peer ranges** (section 4) and a changelog entry, including `@classytic/primitives` and `@classytic/repo-core` set to their next versions (released before arc; tracked in commerce `tasks/open.md`, Dependency upgrades).
7. Later, separately: `zod/v4/core` types on the public entry points (a type-level widening, api-surface diff); `z.compile` on per-request schemas after a benchmark; `handlerTimeout` pass-through.

Consumer impact (commerce, no installs by the agent): none of the proposed floors is above what `be-prod` has installed (`fastify` 5.12.8, `zod` 4.6.7, `better-auth` 1.7.29, `@fastify/multipart` 10.1.9, `@fastify/rate-limit` 11.3.0). `spine` resolves `@fastify/rate-limit` 11.2.1 and `better-auth` 1.7.18 alongside 1.7.29; both stay inside the proposed ranges. The primitives / repo-core floors move with the owner's release of those packages.
