# Wiki Log

Recent decisions only — a **recency signal, not an archive**. This file loads into context, so it stays small: one line per entry (≤150 chars), ~10 entries max, oldest dropped when it grows.

Full history: `git log -- wiki/` · release detail: [changelog/v2.md](../changelog/v2.md) · current contracts: the wiki page itself.

---
- 2026-12-22 — events — outbox relay: monotonic estimate, first row always tried, claims double back; lease on both clocks.
- 2026-12-17 — core — ⚠ route `rateLimit` keeps `keyGenerator`/`allowList`/`groupId`; other options refuse; `config.rateLimit` beats resource's.
- 2026-12-16 — peers, utils — ⚠ fastify floor 5.12.9 (refused request ran its handler on disconnect); SSE pipe watches the response `close`.
- 2026-12-09 — plugins — raw Mongo availability errors (primary lost) → 503 `arc.service_unavailable` + Retry-After, not 500.
- 2026-12-08 — events — both Redis transports open the duplicate they own when the host client is `lazyConnect`; close drops only that.
- 2026-12-08 — events — `RedisStreamTransport` reads with BLOCK on its own `duplicate()`; a publish no longer waits up to `blockTimeMs`.
- 2026-12-08 — factory, scope — `trustedProxies` (Cloudflare/hops/CIDRs) = one client address; `rateLimit.algorithm: 'token-bucket'`.
- 2026-12-07 — registry — ⚠ manifest, introspection and `/_resources` are views of describe v2 (`RegistryEntry.described`); `getMetadata` removed.
- 2026-12-07 — core, cli, mcp — ⚠ default prefix is the English plural; `defaultLimit` honoured; `arc doctor <entry> --json`; `arc-describe/v2`; `defineRoute`/`InferResource`; coded MCP refusals.
- 2026-12-07 — core, meta, cli — ⚠ unknown/removed config keys refuse boot; strictSchemas default on; `./meta` error catalog + deprecations; `dist/agent-docs/`; `arc agents-md`.
- 2026-12-07 — factory — rate-limit store: boot warm-up, first-call grace, `onOutage` memory/deny(503)/allow + `fleetSize`, mode on `/ready`.
- 2026-12-07 — core — ⚠ parser `maxLimit` above the repository's refuses `defineResource` off-prod; a clamped list page carries `warning`.
- 2026-12-07 — registry — a resource's `GET /facets` is listed in `enumerateRoutes` and route manifests.
- 2026-12-07 — core, registry — ⚠ `customRoutesOnly` keeps the registry entry; only explicit `skipRegistry` opts out of manifests.
- 2026-12-07 — factory, auth, mcp — ⚠ disclosure opt-in: only explicit dev/test env (or preset) shows stacks, raw 500s, drops Secure.
- 2026-12-07 — events — ⚠ outbox `bootCheck`: undelivered at boot logs + red readiness; only an unrunnable relay refuses boot off-prod.
- 2026-12-07 — events — `OUTBOX_DEAD_LETTERED` alert; outbox-admin `POST /dead-letter/:id/discard` `{ reason }`; store `discard`.
- 2026-12-03 — core — ⚠ 2.57: action handler throws go to the app error handler untouched (errorMappers, details, 500 masking).
- 2026-11-21 — presets — preset routes never public by omission; multiTenant guards preset + custom handler routes. wiki/presets.md.
- 2026-11-21 — presets — `routes(permissions, controller)`; arc presets use function handlers; host preset string dispatch warns. wiki/presets.md.
- 2026-11-21 — factory, core, permissions — 2.53: per-user rate key, `ArcBootError`, module invariants, strict ungated reads, warn-once deprecations.
- 2026-11-21 — plugins — ⚠ tracing on OTel SDK 3.x only (`sdk-trace` TracerProvider, semconv constants); peers raised. wiki/peer-deps.md.
