/**
 * `rateLimit.algorithm: 'token-bucket'`: a `burst` capacity refilled at `max` per `timeWindow`.
 * One key per caller holding ONE string, `tokens:µs` (the level and when it was last computed);
 * Redis runs it as one script that reads `TIME`, so every instance shares one clock.
 *
 * Not GCRA, although it is the same policy with one timestamp: GCRA adds a non-representable
 * emission interval to an epoch-ms double on every call, and the error grows with the burst
 * (designs/rate-limit-token-bucket.md has the sweep). Here refill is one integer subtraction per
 * call and a take is `- 1` on a number no larger than the burst.
 *
 * Mapping onto `@fastify/rate-limit`'s store answer `{ current, ttl }` (the plugin derives
 * `remaining = max - current`, `exceeded = current > max`, reset / Retry-After = `ceil(ttl/1000)`):
 * allowed → `current = max - tokensLeft`, `ttl` = ms until full; refused → `current = max + 1`,
 * `ttl` = ms until one token is back.
 */

import type { RateLimitAlgorithm } from "../types/resource/rate-limit.js";

export type { RateLimitAlgorithm };

export const RATE_LIMIT_ALGORITHMS: readonly RateLimitAlgorithm[] = ["fixed", "token-bucket"];

/** One limiter call: `take` spends a token, `read` peeks, `refund` gives one back. */
export type BucketOp = "take" | "read" | "refund";

export interface BucketPolicy {
  /** Tokens refilled per `windowMs` (the sustained rate). */
  readonly max: number;
  readonly windowMs: number;
  /** Bucket capacity; `max` when absent. */
  readonly burst?: number;
}

/** A stored bucket: its level and the server time (integer µs) it was computed at. */
export interface BucketState {
  readonly tokens: number;
  readonly ts: number;
}

export interface BucketStep {
  readonly allowed: boolean;
  /** The state to store; `null` = delete the key (full); `undefined` = leave it. */
  readonly state: BucketState | null | undefined;
  /** Whole tokens left after this call. */
  readonly remaining: number;
  /** Ms until the bucket is full again. */
  readonly resetMs: number;
  /** Ms until one token is back (refused calls only, else 0). */
  readonly retryMs: number;
}

/** Token tolerance: the level is a sum of products, so a whole token may read as 0.999…9. */
const TOKEN_TOLERANCE = 1e-9;
/** Ms tolerance before a `ceil`, so an exact duration is not rounded up by float noise. */
const MS_TOLERANCE = 1e-6;

/**
 * One bucket step at server time `nowUs` (integer microseconds). `TOKEN_BUCKET_LUA` is this
 * function line for line; change both or neither.
 */
export function bucketStep(
  state: BucketState | undefined,
  nowUs: number,
  policy: BucketPolicy,
  op: BucketOp,
): BucketStep {
  const burst = policy.burst ?? policy.max;
  if (policy.max <= 0 || burst <= 0)
    // A zero rate never refills: refuse, retry after a window (the fixed window's answer).
    return {
      allowed: op !== "take",
      state: undefined,
      remaining: 0,
      resetMs: policy.windowMs,
      retryMs: op === "take" ? policy.windowMs : 0,
    };
  const ratePerUs = policy.max / (policy.windowMs * 1000);
  let tokens = burst;
  if (state) tokens = Math.min(burst, state.tokens + Math.max(0, nowUs - state.ts) * ratePerUs);
  let allowed = true;
  if (op === "take") {
    if (tokens + TOKEN_TOLERANCE >= 1) tokens = Math.max(0, tokens - 1);
    else allowed = false;
  } else if (op === "refund") tokens = Math.min(burst, tokens + 1);
  const msPerToken = policy.windowMs / policy.max;
  const resetMs = Math.max(0, Math.ceil((burst - tokens) * msPerToken - MS_TOLERANCE));
  const write = op !== "read" && allowed;
  return {
    allowed,
    state: write ? (resetMs > 0 ? { tokens, ts: nowUs } : null) : undefined,
    remaining: Math.floor(tokens + TOKEN_TOLERANCE),
    resetMs,
    retryMs: allowed ? 0 : Math.max(1, Math.ceil((1 - tokens) * msPerToken - MS_TOLERANCE)),
  };
}

/** The `@fastify/rate-limit` store answer for one step (see the file header). */
export function toStoreResult(step: BucketStep, max: number): { current: number; ttl: number } {
  if (!step.allowed) return { current: max + 1, ttl: step.retryMs };
  return { current: max - step.remaining, ttl: step.resetMs };
}

/**
 * The policy one instance enforces when `fleetSize` instances share it in memory (the shared
 * store is down): capacity and refill rate are both split, so the fleet together stays at the
 * declared burst and rate.
 */
export function fleetPolicy(policy: BucketPolicy, fleetSize: number | undefined): BucketPolicy {
  if (!fleetSize || fleetSize <= 1) return policy;
  const burst = policy.burst ?? policy.max;
  return {
    max: policy.max,
    windowMs: policy.windowMs * fleetSize,
    burst: Math.max(1, Math.ceil(burst / fleetSize)),
  };
}

/** In-process buckets; the oldest key is dropped at capacity, a full bucket is forgotten. */
export class MemoryBuckets {
  private readonly buckets = new Map<string, { state: BucketState; expires: number }>();
  private readonly capacity: number;
  private readonly now: () => number;

  constructor(capacity = 10_000, now: () => number = Date.now) {
    this.capacity = capacity;
    this.now = now;
  }

  step(key: string, policy: BucketPolicy, op: BucketOp): BucketStep {
    const nowMs = this.now();
    const slot = this.buckets.get(key);
    const live = slot && slot.expires > nowMs ? slot.state : undefined;
    if (slot && !live) this.buckets.delete(key);
    const result = bucketStep(live, Math.round(nowMs * 1000), policy, op);
    if (result.state === null) this.buckets.delete(key);
    else if (result.state) {
      if (!this.buckets.has(key) && this.buckets.size >= this.capacity) this.evict(nowMs);
      this.buckets.delete(key);
      this.buckets.set(key, { state: result.state, expires: nowMs + result.resetMs });
    }
    return result;
  }

  private evict(nowMs: number): void {
    for (const [key, slot] of this.buckets) if (slot.expires <= nowMs) this.buckets.delete(key);
    while (this.buckets.size >= this.capacity) {
      const oldest = this.buckets.keys().next().value;
      if (oldest === undefined) break;
      this.buckets.delete(oldest);
    }
  }
}

/**
 * `bucketStep` in Redis: one key, one call, the server's clock. ARGV: max, windowMs, burst, op
 * (1 take, 0 read, -1 refund). Returns integers (Redis truncates Lua numbers): allowed,
 * remaining, resetMs, retryMs. The key expires when the bucket is full, so full = absent.
 */
export const TOKEN_BUCKET_LUA = `-- arc token-bucket v1
local max = tonumber(ARGV[1])
local windowMs = tonumber(ARGV[2])
local burst = tonumber(ARGV[3])
local op = tonumber(ARGV[4])
local t = redis.call('TIME')
local nowUs = tonumber(t[1]) * 1000000 + tonumber(t[2])
local ratePerUs = max / (windowMs * 1000)
local tokens = burst
local stored = redis.call('GET', KEYS[1])
if stored then
  local sep = string.find(stored, ':', 1, true)
  if sep then
    local level = tonumber(string.sub(stored, 1, sep - 1))
    local ts = tonumber(string.sub(stored, sep + 1))
    if level and ts then
      local elapsed = nowUs - ts
      if elapsed < 0 then elapsed = 0 end
      tokens = math.min(burst, level + elapsed * ratePerUs)
    end
  end
end
local allowed = 1
if op > 0 then
  if tokens + 1e-9 >= 1 then
    tokens = math.max(0, tokens - 1)
  else
    allowed = 0
  end
elseif op < 0 then
  tokens = math.min(burst, tokens + 1)
end
local msPerToken = windowMs / max
local resetMs = math.ceil((burst - tokens) * msPerToken - 1e-6)
if resetMs < 0 then resetMs = 0 end
if op ~= 0 and allowed == 1 then
  if resetMs > 0 then
    redis.call('SET', KEYS[1], string.format('%.17g', tokens) .. ':' .. string.format('%.0f', nowUs), 'PX', resetMs)
  else
    redis.call('DEL', KEYS[1])
  end
end
local retryMs = 0
if allowed == 0 then
  retryMs = math.ceil((1 - tokens) * msPerToken - 1e-6)
  if retryMs < 1 then retryMs = 1 end
end
return { allowed, math.floor(tokens + 1e-9), resetMs, retryMs }
`;

/** The ioredis command name `TOKEN_BUCKET_LUA` is defined under (versioned with the script). */
export const TOKEN_BUCKET_COMMAND = "arcTokenBucketV1";

const OP_CODE: Record<BucketOp, number> = { take: 1, read: 0, refund: -1 };

/** The ioredis surface the bucket store needs: `defineCommand` and the command it defines. */
export interface BucketRedisClient {
  defineCommand(name: string, definition: { numberOfKeys: number; lua: string }): void;
}

type BucketCommand = (
  key: string,
  max: number,
  windowMs: number,
  burst: number,
  op: number,
  cb: (err: Error | null, res?: unknown) => void,
) => void;

/** Define the script on the client once (ioredis runs it by EVALSHA, falling back to EVAL). */
export function defineBucketCommand(redis: BucketRedisClient): void {
  if (typeof Reflect.get(redis, TOKEN_BUCKET_COMMAND) === "function") return;
  redis.defineCommand(TOKEN_BUCKET_COMMAND, { numberOfKeys: 1, lua: TOKEN_BUCKET_LUA });
}

/** Run one step in Redis; the state stays server-side. */
export function runRedisBucket(
  redis: BucketRedisClient,
  key: string,
  policy: BucketPolicy,
  op: BucketOp,
  cb: (err: Error | null, step?: BucketStep) => void,
): void {
  const burst = policy.burst ?? policy.max;
  if (policy.max <= 0 || burst <= 0) {
    cb(null, bucketStep(undefined, 0, policy, op));
    return;
  }
  const command = Reflect.get(redis, TOKEN_BUCKET_COMMAND) as BucketCommand | undefined;
  if (typeof command !== "function") {
    cb(new Error(`[arc] rate-limit: the Redis client has no ${TOKEN_BUCKET_COMMAND} command`));
    return;
  }
  command.call(redis, key, policy.max, policy.windowMs, burst, OP_CODE[op], (err, res) => {
    if (err) return cb(err);
    if (!Array.isArray(res) || res.length < 4) {
      cb(new Error("[arc] rate-limit: the token-bucket script returned an unexpected reply"));
      return;
    }
    const [allowed, remaining, resetMs, retryMs] = res.map(Number) as [
      number,
      number,
      number,
      number,
    ];
    cb(null, { allowed: allowed === 1, state: undefined, remaining, resetMs, retryMs });
  });
}
