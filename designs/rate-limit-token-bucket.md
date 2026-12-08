# `rateLimit.algorithm: "token-bucket"`: design note

Status: **implemented** (opt-in; `fixed` stays the default). This is proposal 5 in [rate-limit-evidence-2026-12.md](rate-limit-evidence-2026-12.md). Code: `src/permissions/rateLimitAlgorithm.ts` (the policy and the Lua), `src/factory/security/rateLimitBucketStore.ts` (the store arc hands `@fastify/rate-limit`), `src/factory/security/rateLimitStore.ts` (the fallback).

## Choice

| | exact at window edges | burst vs rate | Redis cost per key | clock | Redis down (`storeFallback`) | `@fastify/rate-limit` store + headers |
|---|---|---|---|---|---|---|
| fixed window (plugin default) | no: up to 2x `max` across an edge | one number | 1 int, `INCR`+`PEXPIRE` in 1 script | Redis TTL | memory windows, `fleetSize` share | native; reset = end of window |
| sliding-window counter (Cloudflare) | approximate: Cloudflare measured 0.003% wrong decisions, 6% mean rate error; the arc lab ~3% over-admission | one number | 2 counters, 1 script | caller or `TIME` | memory, approximate | `current` approximate; Retry-After inexact |
| sliding log | exact | one number | a ZSET entry per request (O(`max`) memory) | `TIME` | memory log | exact, but cost grows with `max` |
| token bucket (Stripe, Envoy) | exact | `burst` capacity, `max`/`timeWindow` rate | 1 string `tokens:µs`, 1 script | `TIME` | memory bucket, `fleetSize` splits burst and rate | remaining = tokens, Retry-After = one token, reset = full |
| GCRA (redis-cell; NGINX `limit_req` is its leaky-bucket form) | exact in theory | as token bucket | 1 TAT, 1 script | `TIME` | as token bucket | as token bucket |

The token bucket and GCRA are one policy; they differ in what is stored. GCRA adds the emission interval (`window / max`, rarely representable) to an epoch-millisecond double on every admitted call, so its error grows with the burst. A sweep of 19,302 configurations (rates 1 to 5,000 per window, windows 1 s to 1 day, epoch-scale clocks), with the TAT kept at full precision and a tolerance scaled to the burst, found 736 where GCRA refused a token it owed and 587 where it admitted one too many. Stored as `tokens:µs`, the bucket refills from one integer subtraction per call and spends by `- 1` on a number no larger than the burst: the same sweep (19,125 configurations) has no miss and no drift under steady refill. So arc builds the token bucket, with GCRA's footprint: one key, one value, one call. `tests/permissions/rateLimitAlgorithm.test.ts` pins both properties; replacing the stored level with a GCRA TAT turns it red.

Sources: Redis scripting docs (effects replication, the default from Redis 5 and the only mode from 7, makes `TIME` in a writing script safe); redis-cell `CL.THROTTLE`; Cloudflare "Counting things, a lot of different things"; Stripe "Scaling your API with rate limiters"; GitHub "How we scaled the GitHub API with a sharded, replicated rate limiter in Redis" (reset computed from two reads drifted: the script returns reset from the same call); Envoy local rate limit (per-process token bucket); NGINX `ngx_http_limit_req_module` (per-instance shared memory, sync only commercially); IETF draft-ietf-httpapi-ratelimit-headers-12.

## API

```typescript
createApp({
  rateLimit: {
    redis,
    algorithm: 'token-bucket',  // 'fixed' (default) | 'token-bucket'
    max: 100,                   // tokens refilled per timeWindow (the sustained rate)
    timeWindow: '1 minute',
    burst: 20,                  // bucket capacity; default = max
    storeFallback: { onOutage: 'memory', fleetSize: 4 },
  },
});
// Per route (plain or resource): rateLimit: { max: 5, timeWindow: '1 minute', burst: 2, algorithm: 'token-bucket' }
```

- `algorithm` is app-wide; a route's `config.rateLimit.algorithm` or a resource's `rateLimit.algorithm` overrides it. `burst` follows the algorithm it was declared with: a route that switches algorithm does not inherit the app's burst.
- Refused at boot (`rate-limit-option-invalid`): `token-bucket` with `store` (arc builds the store), `continueExceeding`, `exponentialBackoff`, `ban`; `burst` on `fixed`; an unknown `algorithm`. A route asking for `token-bucket` over a custom `store` refuses at registration. A resource limit is built at registration, so its refusal is a boot failure too.
- `plan` works unchanged: it resolves `max` per request and the store receives it; `burst` (when set) is the capacity for every plan.
- Without a shared store arc hands the plugin its own store anyway: `fixed` is the plugin's `LocalStore`, `token-bucket` an in-memory bucket of the same shape.

## Store

The plugin calls `incr(key, cb, timeWindow, max) → cb(null, { current, ttl })` and derives `remaining = max - current`, `exceeded = current > max`, reset / Retry-After = `ceil(ttl / 1000)`. The bucket answers:

| bucket result | `current` | `ttl` |
|---|---|---|
| allowed, `tokens` left | `max - tokens` (so `remaining = tokens`; negative when `burst > max`) | ms until the bucket is full |
| refused | `max + 1` | ms until one token is back (Retry-After) |

`read` (`{ increment: false }`) is the script with op 0 and no write; `decr` (`{ refund: true }`) adds one token, capped at the burst. The fallback wraps the store unchanged: warm-up, `firstCallTimeoutMs`, `onOutage`, `onStatus` and readiness apply as for `fixed`; the degraded `memory` answer is a bucket whose capacity and refill rate are both divided by `fleetSize`.

## Lua

`TOKEN_BUCKET_LUA` in `rateLimitAlgorithm.ts`, line for line with `bucketStep`. ARGV: `max`, `windowMs`, `burst`, op (1 take, 0 read, -1 refund). `TIME` gives integer microseconds; the level is written with `%.17g` (a double round-trips) and the key expires when the bucket is full, so a full bucket is an absent key. ioredis `defineCommand` runs it by `EVALSHA` with the `NOSCRIPT → EVAL` fallback; the command name carries the script version (`arcTokenBucketV1`).

## Headers

The plugin emits them: `x-ratelimit-limit` = `max`, `x-ratelimit-remaining` = whole tokens left, `x-ratelimit-reset` = seconds until full; on refusal `retry-after` = seconds until the next token. `enableDraftSpec: true` switches to the plugin's `ratelimit-*` labels. The current IETF draft (-12) uses structured fields `RateLimit-Policy: "default";q=100;w=60` and `RateLimit: "default";a=7;w=…` (`a` = available quota; earlier drafts' `r`/`t` are gone, and Retry-After takes precedence). Emitting them needs arc's own header hook (`onRequest` / `preSerialization`): a follow-up.

## Migration

- **Opt-in.** No host changes behaviour until it sets `algorithm`.
- **Keys.** Buckets live under `${nameSpace}tb:`, never a fixed-window key (a string `tokens:µs` read by `INCR` would be an error, and two algorithms must never count into one key). The per-IP ceiling stays `fixed`.
- **Switching an app.** Every key starts full, so each caller can spend `burst` at the switch; during a rolling deploy old instances count windows and new ones buckets (two budgets, at most 2x, for the length of the deploy). For a limit that guards money, switch with a drained fleet.
- **Cost.** One `EVALSHA` and one short string per key, against `INCR` + `PEXPIRE`: same round trips, about the same memory.

## Tests

- `tests/permissions/rateLimitAlgorithm.test.ts`: fake clock; burst, refill, Retry-After, no edge burst at a real minute boundary, exactness at epoch magnitude, steady-rate drift, fleet split, the store mapping.
- `tests/factory/rate-limit-token-bucket.test.ts`: real ioredis against the RESP stub on a moved clock (fixed admits 19 inside 200 ms across an edge, the bucket 10), exact headers, the `tb:` namespace, a route opting in, the memory store, the resource / `groupId` limiter, `memory` and `deny` while degraded, every boot refusal.
- `tests/contract/rate-limit-bucket-live.test.ts` (`REDIS_URL`): the Lua on a real server: `TIME` stamping, the stored fraction, TTL = time until full, expiry back to full, read never writes, refund, agreement with `bucketStep`.
