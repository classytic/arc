/**
 * The identity map of the CURRENT unit of work — a request, an event delivery, a job run — so no record is read
 * twice in it (`@classytic/repo-core/identity-map`).
 *
 * arc owns the lifetime, repositories never import arc: a host injects `requestIdentityMap` at bind time,
 * `identityMapPlugin({ resolve: requestIdentityMap })`. Awaited calls and inline event handlers inherit the unit's
 * map; the map closes when the unit ends (the response is sent, the scope `runWorkScope` opened settles), after
 * which a leaked continuation reads straight through. A relay delivery opens its own scope, so its own map; a
 * retried handler attempt runs under `withFreshIdentityMap`. Outside a unit there is no map and every read goes
 * to the database. Pinned by `tests/context/identity-map.test.ts`.
 */

import { createIdentityMapStore, type IdentityMapStore } from "@classytic/repo-core/identity-map";
import { type RequestStore, requestContext } from "./requestContext.js";
import { scopedValue } from "./workScope.js";

/** The slot the per-unit map hangs off. */
const SLOT = Symbol.for("arc.identityMap");

/** The open map of the current unit of work, created on first use; `undefined` outside a unit or after it ended. */
export function requestIdentityMap(): IdentityMapStore | undefined {
  const map = scopedValue(SLOT, createIdentityMapStore);
  return map && !map.closed ? map : undefined;
}

/**
 * End the unit's map. A unit that allocated none gets a closed one in the slot, so a lookup after the unit ended
 * reads through instead of allocating a fresh map on a finished scope. Called by whoever ends the unit.
 */
export function closeIdentityMap(store: RequestStore | undefined): void {
  if (!store) return;
  const map =
    (Reflect.get(store, SLOT) as IdentityMapStore | undefined) ?? createIdentityMapStore();
  map.close();
  Reflect.set(store, SLOT, map);
}

/**
 * Run `fn` with a map of its own, closed when `fn` settles: a retried attempt must not see rows read by the attempt
 * that failed. The rest of the unit's store (user, branch, correlation id) is inherited.
 */
export function withFreshIdentityMap<T>(fn: () => T): T {
  const parent = requestContext.get();
  if (!parent) return fn();
  const child: RequestStore = { ...parent };
  Reflect.deleteProperty(child, SLOT);
  return requestContext.run(child, () => settleThen(fn, () => closeIdentityMap(child)));
}

/** Run `fn` and call `after` once it settles, sync or async, without changing what `fn` returns or throws. */
export function settleThen<T>(fn: () => T, after: () => void): T {
  let result: T;
  try {
    result = fn();
  } catch (err) {
    after();
    throw err;
  }
  if (result && typeof (result as { then?: unknown }).then === "function") {
    return (result as unknown as Promise<unknown>).finally(after) as T;
  }
  after();
  return result;
}
