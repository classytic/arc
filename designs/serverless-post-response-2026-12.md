# Work after the response on serverless runtimes (2026-12)

Status: **implemented** (`src/utils/afterResponse.ts`; tests `tests/utils/after-response.test.ts`, `tests/outbox-admin/drain-route.test.ts`, `tests/http-cache/durable-delivery.test.ts`). Not yet run on a real Vercel, Lambda or Workers deployment.

## The problem

Arc runs work after the response bytes leave: `onResponse` hooks that await a store, `void` promises,
`setImmediate`/`setTimeout` nudges, interval loops. On a long-lived Node server that work finishes. On a
platform that bills or schedules per request it may not:

| Platform | What happens to work after the response | Platform escape hatch |
|---|---|---|
| Vercel Functions (Fluid) | the instance can be suspended between requests; work outside the invocation is not kept alive | `waitUntil(promise)` from `@vercel/functions`; "Promises passed to `waitUntil()` will have the same timeout as the function itself" (Vercel functions-package docs) |
| Cloud Run, request-based billing | CPU is throttled to near zero once the response is sent | none; instance-based billing, or finish before responding |
| AWS Lambda | the process is frozen when the handler's promise settles; work resumes (or not) on the next invocation of that sandbox | none; finish before returning |
| Cloudflare Workers | pending promises outside `ctx.waitUntil` are cancelled after the Response | `ctx.waitUntil(promise)` |

### Verified: `toFetchHandler` returns before async `onResponse` work finishes

`src/factory/edge.ts:130` awaits `app.inject()`. light-my-request resolves inject from a `process.nextTick` on
the response's `finish` (node_modules/light-my-request/lib/response.js:33-39, 73-77); Fastify starts the
`onResponse` chain from its own `finish` listener (node_modules/fastify/lib/reply.js:975-1016). So inject
resolves after the synchronous prefix of the first `onResponse` hook only. Measured with Fastify 5.12.8:

```
onResponse A: async, awaits 50 ms; onResponse B: async, sets a flag
after inject:   { a: 'sync-start', b: 'pending' }
after 100 ms:   { a: 'done',       b: 'done' }
```

Two consequences:

1. Every `onResponse` hook that awaits I/O (and every hook registered after it) runs after the fetch handler
   has returned its `Response`. On Lambda and Workers that is after the platform may freeze or cancel.
2. Hooks run in sequence, so a sync hook (metrics, response-cache invalidation) registered after an
   I/O-awaiting one (idempotency unlock) inherits that hook's delay. On a long-lived server this is only
   latency in the hook chain; on serverless it decides whether the sync hook runs at all.

## Audit

Loss class: **data** = a durable record or counter is lost or left wrong; **stuck** = a durable record is
left in a state that heals only by timeout or an operator; **latency** = durable data delivered late,
possibly unboundedly late without a trigger; **optimisation** = cache, metric or trace only.

Edge column: preset `'edge'` + `toFetchHandler` on Lambda/Workers, from the inject timing above.

| # | Work | file:line | Loss class | Edge + toFetchHandler |
|---|---|---|---|---|
| 1 | idempotency lock release after a non-2xx (or an unfenced 2xx) | `idempotency/idempotencyPlugin.ts:676-682` (awaits `store.unlock`, `idempotency/acquire.ts:42-50`) | **stuck**: retries with the same key get 409 "already in progress" (`idempotencyPlugin.ts:508-522`) until `lockTimeoutMs` (30 s, `idempotency/timing.ts:3`). The 2xx completion record is written pre-flush in `onSend` (`:642-663`), so no response is lost | unlock runs after the Response is returned; frozen or cancelled |
| 2 | usage metering `api.requests` / `api.egress.bytes` | `usage/usagePlugin.ts:177-186` (`void record()` inside `onResponse`) | **data**: a quota/billing counter misses the request | doubly detached; lost on freeze; store client may be dead on thaw |
| 3 | OpenTelemetry span end + export | `plugins/tracing.ts:409-429` (sync `span.end()`), export by `BatchSpanProcessor` (`:254`) on its own timer; flushed only by `provider.shutdown()` at close (`:358`) | optimisation (traces) | spans buffered at freeze are lost; nothing calls `forceFlush` per request |
| 4 | Prometheus request counters | `plugins/metrics.ts:277-290` | optimisation | sync, runs if no earlier hook awaits I/O; per-instance counters are not meaningful on serverless anyway |
| 5 | health HTTP counters | `plugins/health.ts:384-392` | optimisation | off under `'edge'` (preset disables health) |
| 6 | response-cache invalidation on a 2xx mutation | `plugins/response-cache.ts:353-380` | optimisation, with a read-your-write window: a concurrent GET on the same Fluid instance between flush and the hook can be served stale | sync; delayed behind #1 when both are on |
| 7 | identity-map close | `core/arcCorePlugin.ts:195-198` | none (memory) | sync |
| 8 | outbox nudge after commit (`requestDrain`, `createRelayNudge`) | `events/outbox-module.ts:737-748` -> `setImmediate` lane `:1032-1036`; `factory/module/relay-nudge.ts` | **latency**: the row is committed; only the early relay is lost | lost on freeze; the row waits for the next relay pass |
| 9 | outbox relay and health-alarm schedule arms | `events/outbox-module.ts:945-1007` (timer arms via `plugins/schedules.ts:324`) | **latency, unbounded**: on a suspended instance no tick fires; nothing else drains | the `'edge'` preset leaves these arms mounted; no warning |
| 10 | outbox boot check | `events/outbox-module.ts:883-914`; `'log'` mode is `void checkAtBoot` (`:891`), `'refuse'` (default outside production, `:447`) awaits a drain at `onReady` | `'log'`: a drain cut short leaves rows leased until `leaseMs`; `'refuse'`: adds a drain to every cold start | with `autoReady`, the first request pays it |
| 11 | CDN purge batching | `http-cache/invalidation/invalidator.ts:71-78` (`setTimeout` of `batchWindowMs`, default 100, `http-cache/enforce/http-cache.plugin.ts:132`) | best-effort delivery: CDN serves stale until TTL | lost on freeze |
| 12 | **durable** CDN purge delivery | `http-cache/invalidation/durable.ts:90-96` persists only when #11's window flushes; relay `setInterval` `:87` | **data**: tags sit in memory for the window before reaching the outbox store, so a freeze, crash or deploy inside the window drops a "durable" invalidation (see Bugs) | lost on freeze; relay never ticks |
| 13 | cleanup run with the default queue | `cleanup/service.ts:184-192` (`queueMicrotask` -> `processRun`), lease heartbeat `:207-220` | **stuck**: the run record is durable but the recipe stops mid-way; the default queue never redelivers (documented `:60`) | stops when the request ends |
| 14 | SWR cache refresh | `core/BaseCrudController.ts:707-718` (`scheduleBackground` = `setImmediate`) | optimisation | lost; next reader refreshes |
| 15 | cluster circuit-breaker bookkeeping | `utils/circuitBreaker.ts:439-453`, `:467` | optimisation (replicas trip later) | lost |
| 16 | compensation `fireAndForget` steps | `utils/compensation.ts:150-172` | **data**, host-defined: the step's side effect (an email, a notification) never runs | lost |
| 17 | auth audit manual `emit` and pre-attach drain | `auth/audit.ts:579-581` (`void dispatch`), `:562-576` | **data**: an audit record | lost |
| 18 | Redis pub/sub subscriber handlers | `events/transports/redis.ts:371-381` | already at-most-once; a suspended instance misses messages | handlers on an idle instance do not run |
| 19 | Redis Streams consumer loop | `events/transports/redis-stream.ts:390` | latency (entries stay pending, durable) | the loop runs only while an invocation keeps the instance warm |
| 20 | audit retention purge | `audit/auditPlugin.ts:351-357` (`setInterval`) | optimisation (retention) | does not run |
| 21 | rate-limit store warm-up | `factory/security/rateLimitStore.ts:499-518` | cold start: up to `warmupMs` (5 s) at ready | `'edge'` disables rate limiting by default |
| 22 | Fastify's `request completed` log line | `node_modules/fastify/lib/reply.js:1019-1021`, after the hook chain | log line late or missing | after #1 |

Sweep notes: every other `void`, `.then(` and `.catch(` in `src/` is boot-time (`factory/createApp.ts:633`,
`plugins/tracing.ts:298`), shutdown (`plugins/gracefulShutdown.ts:174`, `plugins/processExit.ts:103`), inside a
streaming or socket connection that already needs a live process (`plugins/sse.ts`, `utils/replayStream.ts`,
`integrations/websocket/*`), or awaited by its caller. CRUD event emission (`core/arcCorePlugin.ts:228-258`) and
auto-audit (`audit/auditPlugin.ts:410-440`) await inside the request, as do inline webhooks on the memory
transport (`integrations/webhooks.ts:561`).

## Proposal: one `waitUntil` seam

### Shape, from what Next.js and Hono developers already know

- **Hono** passes the platform's execution context into `fetch` per request
  (`hono/src/hono-base.ts:498-501`, `fetch(request, env?, executionCtx?)`) and exposes it as
  `c.executionCtx.waitUntil(promise)` (`hono/src/context.ts:31-37`), which throws when the adapter gave none
  (`context.ts:391-397`). Its cache middleware is the pattern arc needs: `waitUntil(cache.put())` by default,
  `wait: true` to await inline where no context exists ("Required to be true for the Deno environment",
  `hono/src/middleware/cache/index.ts:162`, `:318-322`).
- **Next.js** exposes `after(task)` (`next.js/packages/next/src/server/after/after.ts:10-23`), which throws
  outside a request. Under it, the server resolves ONE `waitUntil` per request
  (`server/base-server.ts:2333-2357`): the platform's (`Symbol.for('@next/request-context')`,
  `server/after/builtin-request-context.ts:3-28`); in serverless "minimal mode" with none, it refuses rather
  than use a no-op ("using a noop would likely lead to incorrect behavior, because we have no way of keeping
  the invocation alive", `base-server.ts:2344-2354`); on a self-hosted server it collects promises and awaits
  them on server close (`server/next-server.ts:2360-2372`, `AwaiterOnce` in `server/after/awaiter.ts:8-70`).
  It registers with `waitUntil` BEFORE the handler returns, because some adapters capture the promises at
  that point (`server/after/after-context.ts:80-82`), and fails loudly when `waitUntil` is missing
  (`after-context.ts:255-259`).
- **FastAPI/Starlette** `BackgroundTasks` attach to the response and run inside the same ASGI call after
  the body is sent (`fastapi/fastapi/routing.py:769-770`, `fastapi/fastapi/background.py:6-12`), so a
  buffered serverless adapter that awaits the whole call awaits the tasks too. That is the "await all"
  mode below.

### What arc would add

1. **Handler API, Hono's name:** `request.waitUntil(promise)`. Also on the arc handler context as
   `ctx.waitUntil`. Not `after()` on the instance: `fastify.after()` is avvio's and taken.
2. **Arc's own subsystems use the same seam.** A hook registers post-response work and does not await it:
   `request.waitUntil(releaseIdempotencyLock(...))`. Because no hook awaits I/O, the whole `onResponse`
   chain then finishes in one microtask cascade, which also fixes the hook-ordering delay above.
3. **Per request, arc keeps an awaiter** (Next's `AwaiterMulti` semantics: recursive, settled promises
   dropped). In `onRequest` it hands ONE promise to the platform, "this request's post-response work is
   settled", so the platform sees the registration before the response, as Next does.
4. **Where the platform `waitUntil` comes from**, first match wins:

   | Source | Host writes | Used for |
   |---|---|---|
   | per request, Hono/Workers shape | `toFetchHandler(app)` returns `(request, env?, ctx?) => Response`; `ctx.waitUntil` is used for that request | Cloudflare Workers, any fetch runtime with an execution context |
   | app-wide | `createApp({ waitUntil })`, e.g. `import { waitUntil } from '@vercel/functions'` (it resolves the current invocation itself) | Vercel, zero-config or `toFetchHandler` |
   | await all (FastAPI shape) | `toFetchHandler(app, { afterResponse: 'await' })` | Lambda, Cloud Run with request billing: the Response is returned after the request's awaiter settles |
   | long-lived server | nothing (`listen` and no option) | arc tracks the promises and awaits them in `onClose` (Next's self-hosted path) |

   Naming: `runtime` is already `'memory' | 'distributed'` in `CreateAppOptions`
   (`factory/types/app-options.ts:73`), so `createApp({ runtime: { waitUntil } })` would collide. A top-level
   `waitUntil`, typed `(promise: Promise<unknown>) => void`, matches Vercel's and Workers' signature
   exactly and needs no wrapper.
5. **Fail loud.** `toFetchHandler` with neither a per-request context, an app-wide `waitUntil` nor
   `afterResponse: 'await'` logs once at the first request which subsystems will defer work (the
   `'edge'` preset could make `'await'` its default; that is a default change, so the owner decides).
   `request.waitUntil` itself never throws on a long-lived server; on a fetch handler with no source it
   throws like Hono's `executionCtx` getter.
6. **Timers that only exist to batch** (#11) flush through `waitUntil` immediately when a platform source is
   present, instead of arming a timer that will not fire.

## The outbox on serverless

Durability is unchanged: the row is committed in the business transaction. What changes is who relays it.

1. **Nudge:** `requestDrain()` (#8) goes through `request.waitUntil`, so on Vercel the pass usually completes
   inside the invocation. Best effort; latency only.
2. **Guarantee: a scheduled drain route.** Vercel Cron issues a GET with `Authorization: Bearer
   $CRON_SECRET` and runs on production deployments only (Vercel's Fastify guide); Cloud Scheduler sends an
   HTTP request, preferably with an OIDC token. Proposal: `createOutboxAdminModule({ ..., drain: { verify } })`
   mounts `GET|POST {prefix}/drain`:
   - `verify` defaults to a timing-safe bearer-secret check against a secret the host passes
     (`drain: { secret: env.CRON_SECRET }`); a function form accepts Cloud Scheduler OIDC verification.
     The existing `_platformOnly` rule (`outbox-admin/module.ts:211-227`) cannot apply: a cron call has no
     user. The secret IS the platform-only proof; boot refuses a drain route with neither.
   - It calls the outbox module's `drain({ maxPasses, signal })` (`events/outbox-module.ts:750-785`) with a
     signal that aborts before the invocation deadline (Vercel `getDeadline()`, else a `timeoutMs` option),
     then `health()`, and answers `OutboxDrainResult` + health. Leases make overlapping cron runs safe.
   - Pending or dead-lettered rows left after the drain log the same structured markers the boot check uses
     (`OUTBOX_UNDELIVERED_AT_BOOT` fields, under a drain-route marker) and answer 503, so the cron run is red
     in the platform's log.
   - Exempt from rate limiting; no idempotency key (a drain is idempotent by lease).
3. **Boot check:** serverless deployments run `role: 'api'`, so the relay arm is not mounted and the boot
   check is skipped (`events/outbox-module.ts:884-886`, `relayHere`). That is correct for cold starts, which
   must stay cheap, but leaves nobody checking. The drain route takes the check's job; the doc pairs them:
   "`role: 'api'` on serverless requires a drain route".
4. **Schedules under `'edge'`:** the preset leaves timer arms mounted (#9). Proposal: under `'edge'`, a module
   that declares schedule arms and no drain route logs one boot warning naming the arms.

## Bugs found (v1 candidates)

1. **Durable CDN invalidation is not durable during the batch window** (#12). `durable.ts` header says a
   batch survives "a process crash between enqueue and delivery", but the tags wait in memory for
   `batchWindowMs` before `deliver()` writes them to the outbox store. A crash, deploy or freeze in that
   window loses them, on any platform. Fix: persist on `invalidate()` and batch at relay time, or flush
   synchronously when delivery is durable.
2. **`toFetchHandler` returns before async `onResponse` work finishes** (verified above). Its docs list AWS
   Lambda and Cloudflare Workers as targets; on both, the idempotency unlock (#1) and usage counts (#2) can be
   lost. Until the seam exists, the docs should say so.
3. **IO-awaiting `onResponse` hooks delay every later hook** (#1 before #4, #6): latency on a server, loss on
   serverless.
4. Minor: `factory/edge.ts:27` docblock imports `toFetchHandler` from `@classytic/arc/factory/edge`, which is
   not an export subpath (`package.json` `exports` has `./factory` only).

## Open questions for the owner

- Make `afterResponse: 'await'` the default for `toFetchHandler` (correct but slower) or keep the current
  behaviour with a one-time warning?
- Should `createApp({ waitUntil })` also be read by `role: 'api'` deployments to auto-mount nothing on timers?
- Drain route in `outbox-admin` (one operator surface) or in `createOutboxModule` (works without the admin
  module)? This note proposes `outbox-admin`, because it already owns the operator routes.
