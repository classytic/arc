# Wiki Log

Recent decisions only — a **recency signal, not an archive**. This file loads into context, so it stays small: one line per entry (≤150 chars), ~10 entries max, oldest dropped when it grows.

Full history: `git log -- wiki/` · release detail: [changelog/v2.md](../changelog/v2.md) · current contracts: the wiki page itself.

---
- 2027-01-01 — presets, core — ⚠ `/deleted` is not public with the list; ⚠ `?hard=true` needs `permissions.hardDelete`; rules after a trim are zod's.
- 2027-01-01 — factory, utils — ⚠ shed on waiting (1 s delay), not a busy CPU; memory limits from the process; production refusals have no stack.
- 2027-01-01 — collections — `ExpiringMap` (bounded, no timer, one scan a second) + `Clock`: use it for any expiring in-process table.
- 2026-12-31 — core, mcp — ⚠ every rule a zod slot states runs (check only), MCP too; create/update tools take `customSchemas`.
- 2026-12-31 — core, factory — facets take the list's `countStrategy`; `x-facets-capped`; CORS exposes both facet headers.
- 2026-12-31 — events — outbox `concurrency` (order per partition key); in-process transports ack each row, no `publishMany`.
- 2026-12-31 — cache, permissions — ⚠ boot refuses an unserved aggregation `cache`; `allOf` states shared roles or `conditional`.
- 2026-12-30 — permissions, mcp — `anyOf(role, service scope)` reports its roles plus `serviceScopes`, not `authenticated`.
- 2026-12-29 — websocket, mcp, utils — ⚠ WS `Origin` check + 1 MiB frame cap; MCP host check per route; SSE follows the response.
- 2026-12-29 — mcp — ⚠ create/update tools = adapter body + `fieldRules` layered on; rules no longer replace it. wiki/mcp.md.
