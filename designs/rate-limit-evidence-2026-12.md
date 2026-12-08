# Rate limiting under real scale-out: evidence from a GCP load test (2026-12-07)

Status: **evidence + proposals**, nothing implemented in arc. Source lab: `D:/workspace/harness/cloud/google/designs/01-rate-limiter/`
(`results.md`, `results.jsonl`). The lab service is not arc: it re-implements arc's model (fixed window in Redis/Valkey
like `@fastify/rate-limit`'s RedisStore, plus the `rateLimitStore.ts` fallback with the same defaults: 250 ms timeout,
5 s retry) so the behaviour could be measured on Cloud Run with 1 to 10 instances and Memorystore for Valkey.

## What was measured

| Scenario | Allowed vs ideal | Meaning for arc |
|---|---|---|
| Shared store, warm instances, 500 to 5,000 rps | 1.000 to 1.002 | the fixed-window model is accurate across a fleet |
| Shared store, **cold scale-out**, store connected lazily on first request | **1.19** | every new instance hit the 250 ms timeout while connecting and limited alone for 5 s, although the store was healthy |
| Same, but connect + load scripts **before listening** | 1.000, p95 21 ms (was 489) | warm-up removes it |
| Memory-only limiter, several instances | **2.00** (nothing denied at 5,000 rps) | per-instance limits are not limits on autoscaled platforms |
| Store down (outage drill) | **2.00**, 0 errors | API stays up (good) but the limit effectively disappears once instances > demand / max |

## Why arc is likely exposed to the cold-start case

`registerSecurity.ts` registers `@fastify/rate-limit` with the host's ioredis client wrapped by
`applyRateLimitStoreFallback`; nothing waits for that client to be connected (and for the plugin's Lua command to be
loaded) before the server listens. On a fresh instance the first requests wait for TCP connect + the first `EVALSHA`
(NOSCRIPT → `EVAL`), possibly in ioredis's offline queue. Under a burst this can exceed `timeoutMs` (250 ms), flipping
the instance to `fallback` for `retryAfterMs` (5 s). Not yet reproduced with arc itself: **verify with a test** that
boots arc with a Redis that answers after a 300 ms delay and fires 200 concurrent requests.

## Proposals (ordered by value / effort)

1. **Warm the shared store before ready** (small): when `rateLimit.redis`/`store` is set, in `onReady` await
   `redis.ping()` (bounded, e.g. 5 s, then log and continue in fallback). Platforms (Cloud Run, Kubernetes readiness)
   send no traffic until listen/ready, so a new instance starts in `shared` mode.
2. **First-connect grace** (small): do not count "never connected yet" as an outage; allow a longer first-call timeout
   (e.g. 2 s) or skip the fallback switch until the first successful call.
3. **Outage policy option** (medium): `storeFallback: { onOutage: "memory" | "deny" | "allow", fleetSize?: n }`.
   `memory` (today) with `fleetSize` divides `max` by the expected instance count while degraded, so the fleet stays
   near `max`; `deny` for limits that protect money (quotas, OTP sends, payments).
4. **Surface the mode** (small, exists partly): `onStatus` already reports switches; document wiring it to a metric /
   health field and alerting on `fallback` lasting > 1 min.
5. **Token bucket as an option** (medium): same cost as fixed window (one hash per key, one round trip), no 2x burst at
   window edges; useful for per-user API plans. Sliding-window counter measured ~3% over-admission.

## Cost notes for docs

The limiter adds ~0.3 ms per request (one Valkey round trip in-region). A shared Memorystore for Valkey node costs
~USD 23/month; on a single-VM deployment (Dokploy) a Valkey container is enough. On Cloud Run at sustained > ~50 rps of
small requests, instance-based billing is ~9x cheaper than request-based (the USD 0.40 per million request fee
dominates): see the lab's `results.md`.
