# bench/

Measurements, not tests. Nothing here runs in CI or under vitest.

## zod-compile.mjs

```bash
node bench/zod-compile.mjs 500   # ms per case (default 400)
```

`safeParse` per call, standard parser against `z.compile`, on the shapes `routeInput` parses per request.
No arc import, so no build needed. Same machine as below, two runs, ns per parse:

| Schema | valid, standard | valid, compiled | speedup | invalid, standard | invalid, compiled |
|---|---|---|---|---|---|
| body, 10 keys | 1266 to 1545 | 188 to 233 | 6.6x to 6.7x | 3734 to 5028 | 2387 to 2859 |
| querystring, 6 keys | 905 to 1164 | 131 to 134 | 6.9x to 8.7x | 887 to 970 | 145 to 149 |
| action body, 4 keys | 400 to 469 | 44 to 65 | 7.2x to 9.1x | 894 to 1347 | 1286 to 1544 |

`z.compile` of the 10-key body costs 0.39 to 0.55 ms, so `routeInput` compiles a schema on its first parse,
not at boot. Invalid input pays the compiled check and then the standard parser that builds the issues,
so it is no faster (the action body is slower). On valid input a 10-key body saves about 1.1 µs per request.

## cold-start.mjs

```bash
npm run build                  # the script imports dist/, not src/
node bench/cold-start.mjs 20   # runs per setup (default 20)
```

Each run is a fresh child process. The child reports milliseconds since its own process start
(`performance.now()`): arc's `dist/` imported, `await createApp()` resolved, `await app.ready()` resolved, and
the first `app.inject()` answered, plus RSS after ready. The parent adds spawn-to-answered wall time, which
includes Node's own startup. It prints p50/p95 over the runs.

Setups:

| Setup | Options |
|---|---|
| edge, 1 resource | `preset: 'edge'`, `auth: false`, 1 resource |
| default, 1 resource | no preset, `auth: false`, 1 resource |
| default, 10 resources + auth | no preset, `auth: { type: 'jwt' }`, 10 resources behind `requireAuth()`; the first request carries a signed access token |

Data: a plain in-memory repository object (the shape `scripts/bench-http.mjs` uses), passed as
`adapter: { repository, type: 'custom' }`. No database and no mongodb-memory-server, so the numbers are arc,
Fastify and plugins only. A real deployment adds its driver import and connection time.

Plugin cost: Fastify's avvio timing (`app.printPlugins()` after ready), parsed per plugin; a nested plugin's
time is included in its parent's. Most of `createApp` is NOT plugin registration (see below), so the script
also times each peer arc loads with a lazy `import()`, alone in a fresh process.

## Results

Machine: Intel Core i7-14700 (28 logical CPUs), 31.7 GiB RAM, Windows 11 Pro (NT 10.0.26300), x64.
Node v24.20.0. arc 2.57.0 `dist/` built 2026-12-07. 20 runs per setup. Other processes were running on the
machine, so treat absolute values as indicative; the differences between setups are the signal.

| Setup | imported p50/p95 | createApp p50/p95 | ready p50/p95 | first request p50/p95 | spawn -> answered p50/p95 | RSS after ready (p50) |
|---|---|---|---|---|---|---|
| edge, 1 resource | 225 / 252 | 300 / 332 | 327 / 359 | 339 / 371 | 355 / 391 | 97.4 MiB |
| default, 1 resource | 228 / 244 | 329 / 352 | 360 / 382 | 377 / 400 | 393 / 416 | 99.6 MiB |
| default, 10 resources + auth | 220 / 260 | 349 / 396 | 399 / 451 | 416 / 471 | 431 / 486 | 112.6 MiB |

All columns are ms since process start, except RSS. `createApp` minus `imported` (median): edge 76 ms,
default 102 ms, default + 10 resources + auth 130 ms.

Slowest registrations by avvio timing (median):

| Setup | Top entries |
|---|---|
| edge, 1 resource | resourcePlugin 5 ms, resource-registration closure 3 ms, arc-core 1 ms |
| default, 1 resource | resourcePlugin 4 ms, @fastify/cors 2 ms, @fastify/rate-limit 1 ms, @fastify/under-pressure 1 ms, arc-health 1 ms |
| default, 10 resources + auth | arc-auth 18 ms, @fastify/cors 2 ms, @fastify/jwt 2 ms, @fastify/under-pressure 1 ms |

Lazy peer import, alone in a fresh process (median of 5): @fastify/jwt 32 ms, @fastify/sensible 21 ms,
@fastify/multipart 12 ms, @fastify/rate-limit 11 ms, fastify-raw-body 10 ms, @fastify/helmet 7 ms,
@fastify/cors 4 ms, @fastify/under-pressure 4 ms. Alone these include their own share of loading Fastify's
dependencies, so they overstate the in-app cost; they rank which peers dominate.

## Reading it

- Two thirds of a cold start is importing arc's `dist/` (about 225 ms here), the same for every preset.
  Bundling the entry (Vercel and Lambda both trace or bundle) and Vercel's bytecode cache attack this part.
- Preset `'edge'` saves about 25 to 40 ms over the default by skipping helmet, cors, rate limit,
  under-pressure, multipart, raw body, health and graceful shutdown.
- Ten resources plus JWT auth add about 50 ms at p50 over one resource; `arc-auth` (18 ms, mostly loading
  `@fastify/jwt`) is the single largest registration.
- avvio sees under 15 ms of the 76 to 130 ms `createApp` spends; the rest is lazy imports and Fastify
  instance construction, which avvio does not time.
