# Factory

**Summary**: `createApp` is the main entry point. It builds a Fastify instance, registers resources, wires plugins, and returns the app.
**Sources**: src/factory/.
**Last updated**: 2026-12-08 (`trustedProxies` = the one client address; `rateLimit.algorithm: 'token-bucket'`).

---

## Entry

```ts
import { createApp } from '@classytic/arc/factory';

const app = await createApp({
  resources: [...],                 // or resourceDir, or () => Promise<resources>
  auth: { ... },                    // → [[auth]]
  events: { transport: ... },       // → [[events]]
  plugins: { health: true, ... },   // → [[plugins]]
  cors, logger, openapi, mcp,
});
```

## Hardened server contract (2.22 — Fastify best-practices wave)

Full rationale in changelog 2.22 ("hardening wave" sections); the contracts:

- CORS `origin: '*'` + `credentials: true` **throws at boot** (was: silent rewrite to reflect-any-origin). Fixes listed in the error. Policy lives in `factory/security/cors.ts` (`resolveCorsOptions`, pure). Unset `methods` defaults to arc's verbs (a host `cors` object replaces the preset's, and `@fastify/cors` alone allows `GET,HEAD,POST`) only for an explicit origin allow-list (string, array, RegExp); `origin: true` or a function keeps `GET,HEAD,POST` and, with `credentials: true`, warns at boot. `registerSecurity` also warns once at `onReady` when registered routes use a verb the resolved `methods` omit (`corsMissingRouteMethods`).
- Client-sent bad bytes are **always 400, never 500** — one primitive (`utils/jsonBody.ts` `parseJsonBody`) backs the JSON / SCIM / JWE parsers; raw cause logged, never wired.
- Unclassified 500 messages sanitized in prod — `errorHandler({ exposeInternalMessages })`; domain-coded 5xx keep their messages.
- Request id is **server-level** (`genReqId: createRequestIdGenerator()`, automatic) so `request.id`, `request.log`'s `reqId`, requestContext, and the echoed header all agree. Exported for standalone use.
- `arcLog` routes through `fastify.log` via `createPinoWriter` (inherits transports/level/redaction); `logger: false` keeps the console fallback.
- Knobs: `http` (Node `http.createServer` options: `highWaterMark`, header limits, `noDelay`, `keepAlive*`; pass-through, no defaults); `requestTimeout`/`connectionTimeout`/`keepAliveTimeout` pass-throughs (no arc defaults — Node ≥18 bounds slow-loris; a forced requestTimeout would 408 slow uploads); `trustProxy` accepts CIDR / named / list / `true` forms — NOT a hop count (fastify 5.12.1 removed `number` and fails closed: a hop count cannot validate the immediate peer, so padded `X-Forwarded-*` would spoof `request.ip`). Default `false` everywhere incl. the production preset (2.24 fail-closed flip; proxied hosts must set it explicitly).
- Multipart caps every busboy dimension (`fields: 100`, `parts: 120` join `fileSize`/`files`); host `limits` deep-merge per key.

## Plan-aware rate limits

`rateLimit.plan: { resolve, limits, default }` — `resolve(req)` names the caller's plan per request; `limits` maps plan → `{ max }` ceiling within the shared `timeWindow`, `false` = effectively unlimited. Fail-safe, never fail-open: unknown plans and throwing resolvers fall back to `default`, then the global `max`. When `plan` is set and no `keyGenerator` is supplied, arc defaults to `createTenantKeyGenerator()` so buckets follow actors (org → user → client → IP), not addresses. Timing caveat: the limiter runs BEFORE route-level auth, so `resolve` receives the raw request and may need its own header/token lookup — same caveat as the tenant key generator's IP fallback.

## Rate-limit shared store (`storeFallback`)

`security/rateLimitStore.ts` wraps the shared store (`redis` → `@fastify/rate-limit`'s own RedisStore, or `store`) in one `StoreHealth` per app; every route's `child()` shares it, so all limiters switch together. `onReady` awaits `warmup()`: `ping()` + one `incr` on `arc:warmup` (caches the Lua), bounded by `warmupMs` (< `pluginTimeout`, else boot refuses); a timeout degrades the instance, a late answer recovers it. Until the first success a call waits `firstCallTimeoutMs` and a timeout there is not an outage. `onOutage` resolves per store: `child(params)` reads `params.onOutage` (route `config.rateLimit`, or the resource limiter's `createRateLimit` options), else inherits. `deny` is the store's error (503 `arc.rate_limit_unavailable`, `retryAfter` + `headers`), so `skipOnError: true` beside it refuses boot. State reaches readiness through `registerRateLimitStoreStatus` / `getRateLimitStoreStatus` (`permissions/resourceRateLimit.ts`, a `Symbol.for` slot). Host guide: [docs/production-ops/rate-limit-store.mdx](../docs/production-ops/rate-limit-store.mdx). Tests: `tests/factory/rate-limit-{cold-start,store-warmup,store-fallback}.test.ts`.

## Rate-limit algorithm (`algorithm: 'token-bucket'`)

`security/rateLimitBucketStore.ts` is the `store` arc always hands the plugin: `child(params)` resolves `algorithm` / `burst` per limiter (the plugin copies only known keys into its global params, so the app's values are captured in the closure; a route's `config.rateLimit` and `createRateLimit` options reach `child` whole). `fixed` delegates to RedisStore / LocalStore / the host `store`; `token-bucket` runs `permissions/rateLimitAlgorithm.ts` (`bucketStep`, `TOKEN_BUCKET_LUA` line for line) in Redis under `${nameSpace}tb:` or in `MemoryBuckets`. The fallback's degraded counter follows the child's algorithm (`fleetPolicy` splits burst and rate). The per-IP ceiling pins `fixed`. Refusals: `store`, `continueExceeding`, `exponentialBackoff`, `ban`, `burst` on `fixed`. Why a bucket and not GCRA: [designs/rate-limit-token-bucket.md](../designs/rate-limit-token-bucket.md). Tests: `tests/permissions/rateLimitAlgorithm.test.ts`, `tests/factory/rate-limit-token-bucket.test.ts`, `tests/contract/rate-limit-bucket-live.test.ts` (`REDIS_URL`).

## Client identity (`trustedProxies`)

`scope/clientAddress.ts` is the one client address: `clientAddress(req)` feeds the default rate-limit key, the per-IP ceiling, `allowList`, the resource limiter, audit `ipAddress`, usage actors, Better Auth's `x-arc-client-ip` and MCP tool admission (mcpPlugin passes it to the per-request server). With `trustedProxies` createApp compiles it once, derives Fastify's `trustProxy` from the same trust (so `request.ips` agrees), and its first `onRequest` hook sets `request.ip` to the resolved address. Without it, `clientAddress` is `request.ip`. The rule (walk from the socket, a Cloudflare edge hands over to `CF-Connecting-IP`, stop at the first untrusted hop, log once when Cloudflare is declared and bypassed) is the file header. `trustProxy` beside it refuses (`trusted-proxies-conflict`). Edge ranges: `scope/cloudflareRanges.ts`, refreshed by `scripts/refresh-cloudflare-ranges.mjs`. Keys: user → `user:<id>`, API key → `client:<id>`, anonymous → address (IPv6 /64). Hosts read it from one env var with `parseTrustedProxies` (`cloudflare`, `hops=N`, CIDRs, `none`; refuses `true`, `*`, a bare number). Tests: `tests/scope/clientAddress.test.ts`, `tests/factory/trusted-proxies.test.ts`, `tests/integrations/mcp/mcp-client-address.test.ts`.

## `beforeBoot` — pre-everything hook

`createApp({ beforeBoot: async () => connectDatabase(), ... })` is awaited BEFORE arc does anything: no Fastify instance, no module-thunk resolution, no resource imports yet. The canonical slot for the DB connection and anything module-EVAL-time code depends on (engines registering Mongoose models at import → eager `createIndex` → `buffering timed out` when the connection isn't open). Replaces the hand-orchestrated `await connectDatabase()` + dynamic-import ordering tricks hosts carried in composition roots. Runs after option validation. Returning a disposer hands cleanup to arc: once, after every plugin's `onClose`, and on a failed boot, including one before Fastify exists, where no `onClose` runs.

**Option VALUES that need the DB use lazy slots**: options are built before `createApp` is even called, so an eager Better-Auth adapter (`mongodbAdapter(mongoose.connection.getClient().db())` — needs an OPEN connection) would defeat `beforeBoot`. `auth.betterAuth` accepts a sync/async **thunk** resolved during auth registration (post-`beforeBoot`): `betterAuth: () => createBetterAuthAdapter({ auth: getAuth() })`. Same principle as `resources`-as-factory — anything DB-dependent in options is a function, not a value.

Module graph resolution (thunk imports + `dependsOn` topo-sort) is hoisted right after it — pure, fail-fast, and it lets module-shipped `errorMappers` merge into the error handler (see [[modules]]).

## `createWorker` — the headless process role

The SAME options object, two process shapes: `createApp(opts)` serves HTTP; `createWorker(opts)` boots everything runtime-shaped (module lifecycle, events consumers, jobs processors, [[plugins]] `schedulesPlugin`, caching, audit, usage) with ZERO routes — deploy `api ×N, worker ×M` from one composition root. Layered so nothing is forced: the primitive `mountRoutes: false` (resources register registry metadata + adapters without mounting — tenant-purge cascade and per-resource audit keep working on headless replicas), the host-overridable `preset: 'worker'`, and the sugar `createWorker(options, { health? })` returning `ArcWorker { app, exports<T>(), close() }`. Worker initialization failures close the constructed app before rethrowing. Relay and scheduler roles also suppress module resource routes while retaining registry metadata. The sugar strips the API role's HTTP-surface keys (incl. auth — the BA thunk never runs on workers) and deep-merges `arcPlugins`; opt-in `health: { port }` binds the worker's ONLY listener serving the standard healthPlugin. No Redis required — Mongo-only topologies ride streamline + outbox + `mongokit/lock`.

Operational answers: topology is one codebase, two entrypoints (`server.ts` → `createApp`, `worker.ts` → `createWorker`) run as separate processes meeting only at the DB + shared tiers (the existing `runtime: 'distributed'` contract); the worker binds nothing unless `health.port` opts in. Nobody must run one — single-process hosts keep schedules/jobs inside the API app; workers are for when heavy work competes with request latency. Import home is `@classytic/arc/factory` next to `createApp` (no `./worker` subpath; tree-shaken when unused).

## Resource loading

Three paths:
1. `resources: [defineResource(...), ...]` — explicit list.
2. `resources: async () => [defineResource(...), ...]` — async factory for engine-bound resources (runs after `bootstrap[]`).
3. `resourceDir: './src/resources'` — filesystem auto-discovery via `factory/loadResources`.

`loadResources` is the only filesystem loader ([[removed]] lists what it replaced).

### `loadResources({ context })` — engine-bound resources via auto-discovery

Default exports may be a `ResourceLike` OR a factory `(ctx) => ResourceLike | Promise<ResourceLike>`. The factory shape lets engine handles flow into resources without parallel `createXResource(engine)` factory files + a stringly-typed `exclude: [...]` list:

```ts
// resources/catalog/category.resource.ts
import { createMongooseAdapter } from '@classytic/mongokit/adapter';

export default (ctx: AppContext) =>
  defineResource({
    name: 'category',
    // mongokit >=3.21 defaults schemaGenerator (opt out: schemaGenerator: false)
    adapter: createMongooseAdapter({
      model: ctx.catalog.models.Category,
      repository: ctx.catalog.repositories.category,
    }),
  });

// app.ts
resources: async () => {
  const [catalog, flow] = await Promise.all([ensureCatalogEngine(), ensureFlowEngine()]);
  return loadResources(import.meta.url, { context: { catalog, flow } });
}
```

Detection is `typeof default === 'function'` — `defineResource()` returns a class instance (`typeof === 'object'`), so the two shapes are unambiguous. Async factories awaited; thrown / non-resource returns reported via the injected logger as a distinct "factory failure" diagnostic.

### `loadResources({ filter })` — path gate before import

`filter: (absolutePath) => boolean` runs on every discovered file BEFORE import — gated files' modules never evaluate (top-level engine construction of disabled features never fires). This is the one-callback replacement for the feature-flag → resource-dir manifest tiered hosts hand-roll. Distinct from `include`/`exclude`, which match resource NAMES after import.

### Logging — inject a logger, omit for silent

`loadResources` is silent by default. Inject a `{ warn(msg) }` logger to receive skip + factory-failure diagnostics; omit it for silent operation. There is no `silent` flag: the absence of a logger is silence.

## Plugin wiring order matters

Auth → context → org → permissions → resources → events → caching → docs. `createApp` manages the order; do not reorder manually.

## Related
- [[core]] — what `defineResource` produces
- [[plugins]] — which plugins auto-load and which are opt-in
