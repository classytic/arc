# Wiki Log

Recent decisions only — a **recency signal, not an archive**. This file loads into context, so it stays small: one line per entry (≤150 chars), ~10 entries max, oldest dropped when it grows.

Full history: `git log -- wiki/` · release detail: [changelog/v2.md](../changelog/v2.md) · current contracts: the wiki page itself.

---
- 2026-12-31 — core, mcp — ⚠ every rule a zod slot states runs (check only), MCP too; create/update tools take `customSchemas`.
- 2026-12-31 — core, factory — facets take the list's `countStrategy`; `x-facets-capped`; CORS exposes both facet headers.
- 2026-12-31 — events — outbox `concurrency` (order per partition key); in-process transports ack each row, no `publishMany`.
- 2026-12-31 — cache, permissions — ⚠ boot refuses an unserved aggregation `cache`; `allOf` states shared roles or `conditional`.
- 2026-12-30 — permissions, mcp — `anyOf(role, service scope)` reports its roles plus `serviceScopes`, not `authenticated`.
- 2026-12-29 — websocket, mcp, utils — ⚠ WS `Origin` check + 1 MiB frame cap; MCP host check per route; SSE follows the response.
- 2026-12-29 — mcp — ⚠ create/update tools = adapter body + `fieldRules` layered on; rules no longer replace it. wiki/mcp.md.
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
