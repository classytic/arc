/**
 * RepositoryLike → IdempotencyStore adapter.
 *
 * Maps the idempotency store's verbs (get / set / tryLock / unlock / delete /
 * deleteByPrefix / findByPrefix) onto arc's canonical repository primitives
 * (`getOne` / `deleteMany` / `findOneAndUpdate`). `idempotencyPlugin` wraps
 * a passed repository with this helper when you use the `{ repository }`
 * option; the function is also re-exported from `@classytic/arc/idempotency`
 * so consumers can build and decorate the store (metrics, tracing, key
 * namespacing) before passing it via `store:`.
 *
 * Portability: filters compose via `@classytic/repo-core/filter` builders
 * (`and` / `or` / `eq` / `gt` / `lt` / `exists` / `startsWith`) and updates
 * via `@classytic/repo-core/update` (`update({ set, unset, setOnInsert })`).
 * Both IRs compile to Mongo operators on mongokit, SQL predicates on
 * sqlitekit / pgkit, and `WhereInput` / `update` on prismakit. The store
 * therefore runs identically on every backend that implements the
 * `StandardRepo.findOneAndUpdate` + `getOne` + `deleteMany` surface.
 *
 * DO NOT swap `tryLock` for `StandardRepo.getOrCreate()`. `tryLock` resolves
 * TWO paths in one atomic `findOneAndUpdate` — first acquire (no doc yet) and
 * stale-lease TAKEOVER (doc exists, lock expired) — with the dup-key catch
 * disambiguating the concurrent first-time race. `getOrCreate` returns an
 * existing match untouched and cannot mutate it, so the stale row would win
 * forever and the plugin's "a crashed handler eventually unblocks" guarantee
 * would break silently. A hybrid doubles the happy-path round trips for no
 * correctness. `set` is upsert-and-replace, which is not that primitive
 * either. Pinned by `tests/idempotency/get-or-create-evaluation.test.ts`.
 */

import type { RepositoryLike } from "@classytic/repo-core/adapter";
import { and, eq as eqFilter, exists, gt, lt, or, startsWith } from "@classytic/repo-core/filter";
import { update } from "@classytic/repo-core/update";
import { type Clock, systemClock } from "../collections/expiringMap.js";
import { createIsDuplicateKeyError, createSafeGetOne } from "../utils/store-helpers.js";
import type {
  IdempotencyAcquisition,
  IdempotencyResult,
  IdempotencyStore,
} from "./stores/interface.js";

/**
 * The backing repository returned a document whose key does not match the
 * key that was asked for — which means the repository is NOT applying the
 * key filter. Concretely observed (2026-08-14, be-prod): a Mongoose schema
 * with no declared paths (`new Schema({}, { _id: false })`) under a global
 * `mongoose.set('strictQuery', true)` strips EVERY filter key as an
 * "unknown path", so `getOne({ _id: key })` becomes `getOne({})` — one
 * shared document then absorbs every idempotency key, and every request
 * replays the most recent cached response ACROSS KEYS AND ACROSS USERS
 * (a cancel response for order A was served as "success" for order B,
 * which was never actually canceled).
 *
 * That failure mode is silent by construction — every read "succeeds" with
 * a plausible document — so the adapter verifies the identity of every
 * document it gets back and THROWS this instead of trusting it. Returning
 * `undefined` (treat as miss) would be worse, not safer: the very next
 * `tryLock`/`set` on the same broken repository would corrupt the shared
 * document again.
 *
 * Fix on the host side: declare the key path on the schema (e.g.
 * `_id: String`) and/or set `strictQuery: false` in the SCHEMA options so
 * filters on it are never stripped — see `idempotencyPlugin`'s
 * `repository` option docs.
 */
export class IdempotencyStoreMisconfiguredError extends Error {
  readonly code = "IDEMPOTENCY_STORE_MISCONFIGURED";
  constructor(operation: string, expectedKey: string, actualKey: unknown) {
    super(
      `idempotency repository store: ${operation} for key '${expectedKey}' returned a document ` +
        `keyed '${String(actualKey)}' — the repository is not applying the key filter ` +
        `(commonly: a pathless Mongoose schema under strictQuery:true strips the filter to {}). ` +
        `Declare the key path on the schema (e.g. _id: String) and set strictQuery: false in the ` +
        `schema options. Refusing to serve cross-key results.`,
    );
    this.name = "IdempotencyStoreMisconfiguredError";
  }
}

/**
 * Idempotency document shape. The primary-key field is determined by the
 * kit's `repository.idField` (defaults to `_id` on mongokit, `id` on
 * sqlitekit) — using `Record<string, unknown>` keeps the interface
 * driver-agnostic without fighting the type system over a dynamic key.
 */
interface IdempotencyDoc extends Record<string, unknown> {
  result?: {
    statusCode: number;
    headers: Record<string, string>;
    body: unknown;
    bodyEncoding?: "base64";
    requestFingerprint?: string;
  };
  lock?: { requestId: string; expiresAt: Date };
  createdAt: Date;
  expiresAt: Date;
}

export function repositoryAsIdempotencyStore(
  repository: RepositoryLike,
  defaultTtlMs: number,
  clock: Clock = systemClock,
): IdempotencyStore {
  const missing: string[] = [];
  if (typeof repository.getOne !== "function") missing.push("getOne");
  if (typeof repository.deleteMany !== "function") missing.push("deleteMany");
  if (typeof repository.findOneAndUpdate !== "function") missing.push("findOneAndUpdate");
  if (missing.length > 0) {
    throw new Error(
      `idempotencyPlugin: repository is missing required methods: ${missing.join(", ")}. ` +
        "mongokit ≥3.8 satisfies these; other kits must implement them to back idempotency via a repository.",
    );
  }
  const r = repository as Required<
    Pick<RepositoryLike, "getOne" | "deleteMany" | "findOneAndUpdate">
  >;

  // Primary-key column name. Kits declare this on `MinimalRepo.idField`
  // (mongokit → '_id', sqlitekit → 'id', others per their schema). Without
  // it we'd hardcode the Mongo convention and break on SQL-backed stores.
  const idField = repository.idField ?? "_id";

  const isDuplicateKeyError = createIsDuplicateKeyError(repository);
  const safeGetOne = createSafeGetOne(repository);

  /**
   * Every document read back MUST carry the key it was fetched by. A
   * mismatch means the repository dropped the filter (see
   * {@link IdempotencyStoreMisconfiguredError}) — fail loud, never serve
   * or mutate a cross-key document.
   */
  function assertKeyIdentity(operation: string, doc: IdempotencyDoc, expectedKey: string): void {
    const actual = doc[idField];
    if (String(actual) !== expectedKey) {
      throw new IdempotencyStoreMisconfiguredError(operation, expectedKey, actual);
    }
  }

  return {
    name: "repository",
    completionReleasesLock: true,

    async get(key: string): Promise<IdempotencyResult | undefined> {
      const doc = (await safeGetOne(eqFilter(idField, key))) as IdempotencyDoc | null;
      if (!doc) return undefined;
      assertKeyIdentity("get", doc, key);
      return completedResult(doc, key);
    },

    async set(key: string, result: Omit<IdempotencyResult, "key">): Promise<void> {
      const doc = (await r.findOneAndUpdate(
        eqFilter(idField, key),
        update({
          set: {
            result: {
              statusCode: result.statusCode,
              headers: result.headers,
              body: result.body,
              ...(result.bodyEncoding ? { bodyEncoding: result.bodyEncoding } : {}),
              ...(result.requestFingerprint
                ? { requestFingerprint: result.requestFingerprint }
                : {}),
            },
            createdAt: result.createdAt,
            expiresAt: result.expiresAt,
          },
          // Stamp the key on the row itself, not only via the upsert filter:
          // when the filter equality survives (healthy repo) this is a no-op
          // write of the same value; it exists so the row is self-describing
          // for the identity checks and for operators inspecting the store.
          setOnInsert: { [idField]: key },
          unset: ["lock"],
        }),
        { upsert: true, returnDocument: "after" },
      )) as IdempotencyDoc | null;
      // A filter-dropping repository matches an arbitrary existing row here
      // and OVERWRITES its cached response — the exact corruption observed
      // live. Verify what we actually wrote to.
      if (doc) assertKeyIdentity("set", doc, key);
    },

    async setIfLocked(
      key: string,
      requestId: string,
      result: Omit<IdempotencyResult, "key">,
    ): Promise<boolean> {
      const doc = (await r.findOneAndUpdate(
        and(
          eqFilter(idField, key),
          eqFilter("lock.requestId", requestId),
          gt("lock.expiresAt", new Date(clock())),
        ),
        update({
          set: {
            result: {
              statusCode: result.statusCode,
              headers: result.headers,
              body: result.body,
              ...(result.requestFingerprint
                ? { requestFingerprint: result.requestFingerprint }
                : {}),
              ...(result.bodyEncoding ? { bodyEncoding: result.bodyEncoding } : {}),
            },
            createdAt: result.createdAt,
            expiresAt: result.expiresAt,
          },
          unset: ["lock"],
        }),
        { returnDocument: "after" },
      )) as IdempotencyDoc | null;
      if (!doc) return false;
      assertKeyIdentity("setIfLocked", doc, key);
      return true;
    },

    async acquire(
      key: string,
      requestId: string,
      lockTtlMs: number,
    ): Promise<IdempotencyAcquisition> {
      for (let attempt = 0; attempt < 2; attempt++) {
        const now = new Date(clock());
        let doc: IdempotencyDoc | null = null;
        try {
          // Matches only a row with no live completion AND no live lock; a row that has
          // either fails the filter, the upsert collides on the key, and the read below says which.
          doc = (await r.findOneAndUpdate(
            and(
              eqFilter(idField, key),
              or(exists("result.statusCode", false), lt("expiresAt", now)),
              or(exists("lock", false), lt("lock.expiresAt", now)),
            ),
            update({
              set: {
                lock: { requestId, expiresAt: new Date(now.getTime() + lockTtlMs) },
                expiresAt: new Date(now.getTime() + defaultTtlMs),
              },
              unset: ["result"],
              setOnInsert: { [idField]: key, createdAt: now },
            }),
            { upsert: true, returnDocument: "after" },
          )) as IdempotencyDoc | null;
        } catch (err) {
          if (!isDuplicateKeyError(err)) throw err;
        }
        if (doc) {
          assertKeyIdentity("acquire", doc, key);
          return { status: "acquired" };
        }
        const existing = (await safeGetOne(eqFilter(idField, key))) as IdempotencyDoc | null;
        if (existing) {
          assertKeyIdentity("acquire", existing, key);
          const result = completedResult(existing, key);
          if (result) return { status: "completed", result };
          if (existing.lock && new Date(existing.lock.expiresAt) > new Date(clock())) {
            return { status: "locked" };
          }
        }
        // The row changed between the two commands (a lease or result just expired): try once more.
      }
      return { status: "locked" };
    },

    async tryLock(key: string, requestId: string, ttlMs: number): Promise<boolean> {
      const now = new Date(clock());
      const lockExpiresAt = new Date(now.getTime() + ttlMs);
      const docExpiresAt = new Date(now.getTime() + defaultTtlMs);
      try {
        // findOneAndUpdate with upsert + compound filter: acquire lock only
        // when no active lock exists. Returns the (pre- or post-update) doc
        // on success; throws a dup-key error on upsert race → return false.
        //
        // Filter IR handles dot-path fields (`lock.expiresAt`) identically
        // across kits — mongokit dot-accesses, SQL kits treat as nested JSON
        // or require flattened columns (backend-specific, documented per kit).
        const doc = (await r.findOneAndUpdate(
          and(eqFilter(idField, key), or(exists("lock", false), lt("lock.expiresAt", now))),
          update({
            set: { lock: { requestId, expiresAt: lockExpiresAt } },
            setOnInsert: { [idField]: key, createdAt: now, expiresAt: docExpiresAt },
          }),
          { upsert: true, returnDocument: "after" },
        )) as IdempotencyDoc | null;
        // A filter-dropping repository "acquires" the lock on an arbitrary
        // shared row — every caller then wins the same lock and the overlap
        // protection is silently gone. Verify the row is really ours.
        if (doc) assertKeyIdentity("tryLock", doc, key);
        return doc !== null && doc !== undefined;
      } catch (err) {
        if (isDuplicateKeyError(err)) return false;
        throw err;
      }
    },

    async unlock(key: string, requestId: string): Promise<void> {
      const ours = and(eqFilter(idField, key), eqFilter("lock.requestId", requestId));
      // A request released without a recorded response (a refusal: validation, permission, any
      // non-2xx, or a throw) owns a claim-only row. Delete it, so the key leaves no trace and a
      // corrected retry starts clean; leaving it result-less until its TTL kept a row per refusal.
      const removed = (await r.deleteMany(and(ours, exists("result.statusCode", false)))) as
        | { deletedCount?: number }
        | undefined;
      if ((removed?.deletedCount ?? 0) > 0) return;
      // The row holds a result (the step protocol's finish-before-lock race): drop only the lock.
      await r.findOneAndUpdate(ours, update({ unset: ["lock"] }));
    },

    async isLocked(key: string): Promise<boolean> {
      const doc = (await safeGetOne(eqFilter(idField, key))) as IdempotencyDoc | null;
      if (!doc?.lock) return false;
      return new Date(doc.lock.expiresAt) > new Date(clock());
    },

    async delete(key: string): Promise<void> {
      await r.deleteMany(eqFilter(idField, key));
    },

    async deleteByPrefix(prefix: string): Promise<number> {
      // `startsWith` is portable — mongokit compiles to `$regex`, SQL kits
      // compile to `LIKE 'prefix%'`, Prisma to `startsWith`. Wildcard chars
      // in `prefix` (`%`, `_`) are escaped by the builder automatically.
      const result = (await r.deleteMany(startsWith(idField, prefix, "sensitive"))) as {
        deletedCount?: number;
      };
      return result.deletedCount ?? 0;
    },

    async findByPrefix(prefix: string): Promise<IdempotencyResult | undefined> {
      const doc = (await safeGetOne(
        and(
          startsWith(idField, prefix, "sensitive"),
          exists("result.statusCode", true),
          gt("expiresAt", new Date(clock())),
        ),
      )) as IdempotencyDoc | null;
      if (!doc || !isCompleted(doc)) return undefined;
      // Prefix analog of assertKeyIdentity — a doc whose key does not start
      // with the requested prefix means the filter was dropped.
      if (!String(doc[idField] ?? "").startsWith(prefix)) {
        throw new IdempotencyStoreMisconfiguredError("findByPrefix", prefix, doc[idField]);
      }
      return {
        // Extract the matched doc's key via the configured `idField` —
        // returning `doc._id` would break on SQL kits where the column is `id`.
        key: String(doc[idField] ?? prefix),
        ...(doc.result.requestFingerprint
          ? { requestFingerprint: doc.result.requestFingerprint }
          : {}),
        statusCode: doc.result.statusCode,
        headers: doc.result.headers,
        body: doc.result.body,
        createdAt: new Date(doc.createdAt),
        expiresAt: new Date(doc.expiresAt),
      };
    },

    async close(): Promise<void> {
      // Repository lifecycle is owned by the caller.
    },
  };
}

/** The row's unexpired completed response, or `undefined`. */
function completedResult(doc: IdempotencyDoc, key: string): IdempotencyResult | undefined {
  if (!isCompleted(doc)) return undefined;
  if (new Date(doc.expiresAt) < new Date()) return undefined;
  return {
    key,
    ...(doc.result.requestFingerprint ? { requestFingerprint: doc.result.requestFingerprint } : {}),
    statusCode: doc.result.statusCode,
    headers: doc.result.headers,
    body: doc.result.body,
    ...(doc.result.bodyEncoding ? { bodyEncoding: doc.result.bodyEncoding } : {}),
    createdAt: new Date(doc.createdAt),
    expiresAt: new Date(doc.expiresAt),
  };
}

/**
 * A row holds a completed response only when it has a status code. A lock-only row can read back
 * with `result: {}` (a nested path in a mongoose schema); replaying that would answer nothing.
 */
function isCompleted(
  doc: IdempotencyDoc,
): doc is IdempotencyDoc & { result: NonNullable<IdempotencyDoc["result"]> } {
  return typeof doc.result?.statusCode === "number";
}
