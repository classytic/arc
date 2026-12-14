/**
 * A short-TTL cache over Better Auth's session read, safe on many servers (arc 2.59, decision 1
 * of the 2026-12-12 CPU audit: `getSession` was 40% of a trivial authenticated request).
 *
 * arc calls `auth.api.getSession` on every authenticated request: Better Auth's endpoint pipeline
 * plus a store or database read. This serves a repeat of the same credential from a cache for
 * `ttlSeconds` (default 30) and is SAFE across servers when the store is shared (Redis):
 *
 *   - Revocation is immediate, everywhere. Every entry records two generations read from the
 *     store: its user's and a global one. Better Auth's database hooks (the `plugin`) write a NEW
 *     user generation whenever a session of that user is deleted or updated (sign-out, revoke,
 *     password change, ban, an organization switch) or the user row changes; any server's next
 *     read of an older entry is a miss. `invalidateAll()` writes a new global generation.
 *   - No resurrection. A value loaded while a generation changed is served once and not cached
 *     (the change's timestamp is newer than the load's start); an entry written just after a
 *     change carries the old generation and is refused on its next read.
 *   - No per-process state to lose: no pub/sub (Redis pub/sub is at-most-once), no key indexes.
 *
 * The TTL bounds only a change no hook sees (a row edited by hand). A credential is keyed by a
 * SHA-256 of the `Authorization` header and Better Auth's session-token cookie; a request with
 * neither is never cached, and the raw token is never stored. An entry never outlives its
 * session. An authoritative read (`sensitivePaths`) bypasses the cache and drops the entry.
 *
 * Refused combinations (`createBetterAuthAdapter`): the hooks plugin missing from the Better Auth
 * instance (revocations would be invisible); `secondaryStorage` without
 * `session.storeSessionInDatabase` (Better Auth then deletes sessions without its hooks); and,
 * through the runtime audit, an in-process store under `runtime: 'distributed'`.
 *
 * Spine hosts (`@spinekit/auth`) use `session.cache` there instead, which also caches the
 * organization-role reads; do not enable both.
 */

import { createHash, randomBytes } from "node:crypto";
import { ARC_ERROR_CODES } from "@classytic/repo-core/errors";
import type { CacheStore } from "../cache/interface.js";
import { ArcError } from "../utils/errors.js";

/** Better Auth plugin id the adapter looks for. */
export const ARC_SESSION_CACHE_PLUGIN_ID = "arc-session-cache";

/** Clock difference tolerated between servers when a generation's timestamp is compared to a load's start. */
const GENERATION_SKEW_MS = 5_000;

type SessionResult = { user: Record<string, unknown>; session: Record<string, unknown> } | null;

export interface BetterAuthSessionCacheOptions {
  /** Where entries live. Under `runtime: 'distributed'` a shared store (`RedisCacheStore`). */
  readonly store: CacheStore;
  /** Seconds an entry may be served. Default 30. */
  readonly ttlSeconds?: number;
  /** Seconds a rejected credential is remembered (a new sign-in is a new key). Default 5. */
  readonly negativeTtlSeconds?: number;
  /** Key prefix inside the store. Default `arc:sc:`. */
  readonly prefix?: string;
  /** Declared to the runtime audit. Default: `'memory'` for `MemoryCacheStore` (`memory-cache`), else `'shared'`. */
  readonly durability?: "memory" | "shared";
}

export interface BetterAuthSessionCacheStats {
  hits: number;
  misses: number;
  /** hits / (hits + misses); 0 before any lookup. */
  hitRatio: number;
  /** Requests answered from a remembered rejection (not counted in `hits`): watch it for token spray. */
  rejectionsServed: number;
  /** Entries refused because a generation moved (a revocation or change since they were written). */
  staleRejected: number;
  /** Loads served but not cached because a generation moved while they ran. */
  writesSkipped: number;
}

export interface BetterAuthSessionCache {
  /** Add to `betterAuth({ plugins })`: the database hooks that move generations. */
  readonly plugin: {
    readonly id: typeof ARC_SESSION_CACHE_PLUGIN_ID;
    init(): { options: { databaseHooks: Record<string, unknown> } };
  };
  readonly durability: "memory" | "shared";
  readonly ttlSeconds: number;
  /** The session for these headers: cached, or `load()` (Better Auth's `getSession`) on a miss. */
  read(headers: Headers, load: () => Promise<SessionResult>): Promise<SessionResult>;
  /** Drop the entry for these headers (an authoritative read proved it stale). */
  evict(headers: Headers): Promise<void>;
  /** Every server's entries of this user stop matching (a role change made outside Better Auth). */
  invalidateUser(userId: string): Promise<void>;
  /** Every entry on every server stops matching. */
  invalidateAll(): Promise<void>;
  stats(): BetterAuthSessionCacheStats;
}

interface Entry {
  readonly v: SessionResult;
  readonly u?: string;
  readonly g?: string;
  readonly e?: string;
}

const newGeneration = (): string => `${Date.now().toString(36)}.${randomBytes(6).toString("hex")}`;
const generationTime = (gen: string): number => {
  const t = Number.parseInt(gen.split(".")[0] ?? "", 36);
  return Number.isFinite(t) ? t : 0;
};

/** Better Auth's session-token cookie values (`better-auth.session_token`, `__Secure-…`, a custom prefix). */
function sessionCookies(cookieHeader: string | null): string {
  if (!cookieHeader) return "";
  return cookieHeader
    .split(";")
    .map((part) => part.trim())
    .filter((part) => {
      const name = part.slice(0, part.indexOf("="));
      return name.endsWith("session_token");
    })
    .sort()
    .join(";");
}

/** The cache key of a credential, or `null` when the request carries none. */
export function sessionCacheKey(headers: Headers): string | null {
  const authorization = headers.get("authorization") ?? "";
  const cookies = sessionCookies(headers.get("cookie"));
  if (!authorization && !cookies) return null;
  return createHash("sha256").update(`${authorization}\n${cookies}`).digest("hex");
}

export function createBetterAuthSessionCache(
  options: BetterAuthSessionCacheOptions,
): BetterAuthSessionCache {
  const ttlSeconds = options.ttlSeconds ?? 30;
  const negativeTtlSeconds = options.negativeTtlSeconds ?? 5;
  if (!(ttlSeconds > 0) || !(negativeTtlSeconds > 0)) {
    throw new ArcError(
      "createBetterAuthSessionCache: ttlSeconds and negativeTtlSeconds must be positive",
      { code: ARC_ERROR_CODES.AUTH_MISCONFIGURED, statusCode: 500 },
    );
  }
  const { store } = options;
  const prefix = options.prefix ?? "arc:sc:";
  const durability =
    options.durability ??
    (store.name === "memory" || store.name === "memory-cache" ? "memory" : "shared");
  // A generation outlives every entry written under the one it replaced (one TTL, plus a slow write).
  const generationTtl = Math.ceil(ttlSeconds + 60);
  const keys = {
    entry: (key: string) => `${prefix}e:${key}`,
    user: (userId: string) => `${prefix}g:u:${userId}`,
    all: `${prefix}g:all`,
  };
  const counts = { hits: 0, misses: 0, staleRejected: 0, writesSkipped: 0, rejectionsServed: 0 };

  const safe = async <T>(op: () => Promise<T> | T, fallback: T): Promise<T> => {
    try {
      return await op();
    } catch {
      return fallback;
    }
  };

  async function generations(userId: string): Promise<{ g: string; e: string }> {
    const [g, e] = await Promise.all([
      safe(() => store.get(keys.user(userId)), undefined),
      safe(() => store.get(keys.all), undefined),
    ]);
    return { g: typeof g === "string" ? g : "0", e: typeof e === "string" ? e : "0" };
  }

  const bump = async (key: string): Promise<void> => {
    await safe(() => store.set(key, newGeneration(), generationTtl), undefined);
  };

  const invalidateUser = (userId: string) => bump(keys.user(userId));

  const userOf = (row: unknown): string | undefined => {
    const id = (row as { userId?: unknown; id?: unknown } | null | undefined)?.userId;
    return typeof id === "string" && id !== "" ? id : undefined;
  };
  const idOf = (row: unknown): string | undefined => {
    const id = (row as { id?: unknown } | null | undefined)?.id;
    return typeof id === "string" && id !== "" ? id : undefined;
  };
  const onSession = async (row: unknown) => {
    const userId = userOf(row);
    if (userId) await invalidateUser(userId);
  };
  const onUser = async (row: unknown) => {
    const userId = idOf(row);
    if (userId) await invalidateUser(userId);
  };

  return {
    durability,
    ttlSeconds,
    plugin: {
      id: ARC_SESSION_CACHE_PLUGIN_ID,
      init: () => ({
        options: {
          databaseHooks: {
            session: { delete: { after: onSession }, update: { after: onSession } },
            user: { update: { after: onUser }, delete: { after: onUser } },
          },
        },
      }),
    },

    async read(headers, load) {
      const key = sessionCacheKey(headers);
      if (!key) return load();
      const raw = (await safe(() => store.get(keys.entry(key)), undefined)) as Entry | undefined;
      if (raw && typeof raw === "object" && "v" in raw) {
        if (raw.u === undefined) {
          if (raw.v) counts.hits++;
          else counts.rejectionsServed++;
          return raw.v;
        }
        const now = await generations(raw.u);
        if ((raw.g ?? "0") === now.g && (raw.e ?? "0") === now.e) {
          counts.hits++;
          return reviveDates(raw.v);
        }
        counts.staleRejected++;
      }
      counts.misses++;
      const startedAt = Date.now();
      const value = await load();
      const userId = typeof value?.user?.id === "string" ? value.user.id : undefined;
      const expiresAt = value?.session?.expiresAt;
      const remainingMs = expiresAt
        ? new Date(expiresAt as string | Date).getTime() - Date.now()
        : Number.POSITIVE_INFINITY;
      const ttl = Math.min(value ? ttlSeconds : negativeTtlSeconds, Math.floor(remainingMs / 1000));
      if (ttl < 1) return value;
      if (!userId) {
        await safe(() => store.set(keys.entry(key), { v: value } satisfies Entry, ttl), undefined);
        return value;
      }
      const now = await generations(userId);
      const moved = (gen: string) =>
        gen !== "0" && generationTime(gen) >= startedAt - GENERATION_SKEW_MS;
      if (moved(now.g) || moved(now.e)) {
        counts.writesSkipped++;
        return value;
      }
      await safe(
        () =>
          store.set(
            keys.entry(key),
            { v: value, u: userId, g: now.g, e: now.e } satisfies Entry,
            ttl,
          ),
        undefined,
      );
      return value;
    },

    async evict(headers) {
      const key = sessionCacheKey(headers);
      if (key) await safe(() => store.delete(keys.entry(key)), undefined);
    },
    invalidateUser,
    invalidateAll: () => bump(keys.all),
    stats: () => ({
      ...counts,
      hitRatio: counts.hits + counts.misses === 0 ? 0 : counts.hits / (counts.hits + counts.misses),
    }),
  };
}

/** A shared store returns JSON: the session's and user's dates come back as strings. */
function reviveDates(value: SessionResult): SessionResult {
  if (!value) return value;
  const revive = (o: Record<string, unknown>, fields: readonly string[]) => {
    const out = { ...o };
    for (const f of fields) if (typeof out[f] === "string") out[f] = new Date(out[f] as string);
    return out;
  };
  return {
    ...value,
    session: revive(value.session, ["expiresAt", "createdAt", "updatedAt"]),
    user: revive(value.user, ["createdAt", "updatedAt", "banExpires"]),
  };
}
