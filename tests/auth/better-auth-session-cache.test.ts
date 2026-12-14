/**
 * `createBetterAuthSessionCache` on a real Better Auth: two servers (two Better Auth instances on
 * one database, two Fastify apps) share one cache store, as two replicas share Redis. A repeat
 * request skips Better Auth's session read; a sign-out, a revoke or a user change made on server A
 * is seen by server B on its very next request; the unsafe wirings are refused.
 */

import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { bearer } from "better-auth/plugins";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { type BetterAuthHandler, createBetterAuthAdapter } from "../../src/auth/betterAuth.js";
import {
  type BetterAuthSessionCache,
  createBetterAuthSessionCache,
} from "../../src/auth/betterAuthSessionCache.js";
import { MemoryCacheStore } from "../../src/cache/memory.js";

const ORIGIN = "http://localhost:3000";
const apps: FastifyInstance[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((a) => a.close()));
});

/** One database for every server; counts session reads. */
function sharedDatabase() {
  const data = { user: [], session: [], account: [], verification: [] };
  let reads = 0;
  const base = memoryAdapter(data);
  const factory = ((options: Parameters<typeof base>[0]) => {
    const adapter = base(options);
    return new Proxy(adapter, {
      get(target, prop, receiver) {
        const value = Reflect.get(target, prop, receiver);
        if (prop !== "findOne" || typeof value !== "function") return value;
        return (args: { model: string }) => {
          if (args.model === "session") reads++;
          return value.call(target, args);
        };
      },
    });
  }) as typeof base;
  return { factory, reads: () => reads };
}

function realAuth(
  database: ReturnType<typeof sharedDatabase>["factory"],
  cache?: BetterAuthSessionCache,
) {
  return betterAuth({
    database,
    baseURL: "http://localhost:4000",
    secret: "session-cache-test-secret-0123456789abcdef",
    trustedOrigins: [ORIGIN],
    emailAndPassword: { enabled: true, autoSignIn: true },
    plugins: [bearer(), ...(cache ? [cache.plugin as never] : [])],
  });
}

async function server(auth: ReturnType<typeof realAuth>, cache: BetterAuthSessionCache) {
  const ba = createBetterAuthAdapter({
    auth: auth as unknown as BetterAuthHandler,
    openapi: false,
    sessionCache: cache,
  });
  const app = Fastify({ logger: false });
  await app.register(ba.plugin);
  app.get("/me", { preHandler: [ba.authenticate] }, async (req) => ({
    name: (req as unknown as { user?: { name?: string } }).user?.name,
  }));
  await app.ready();
  apps.push(app);
  return app;
}

async function fleet() {
  const db = sharedDatabase();
  const store = new MemoryCacheStore({ maxEntries: 1000 });
  // One store object for both servers stands in for Redis: declare it shared.
  const cacheA = createBetterAuthSessionCache({ store, durability: "shared" });
  const cacheB = createBetterAuthSessionCache({ store, durability: "shared" });
  const authA = realAuth(db.factory, cacheA);
  const authB = realAuth(db.factory, cacheB);
  const a = await server(authA, cacheA);
  const b = await server(authB, cacheB);
  const up = await a.inject({
    method: "POST",
    url: "/api/auth/sign-up/email",
    headers: { "content-type": "application/json", origin: ORIGIN },
    payload: { email: "alice@example.com", password: "supersecure-password-123", name: "Alice" },
  });
  expect(up.statusCode).toBe(200);
  return {
    db,
    a,
    b,
    authA,
    cacheB,
    token: String(up.headers["set-auth-token"]),
    sessionToken: (up.json() as { token: string }).token,
  };
}

const me = async (app: FastifyInstance, token: string) => {
  const res = await app.inject({
    method: "GET",
    url: "/me",
    headers: { authorization: `Bearer ${token}` },
  });
  return {
    status: res.statusCode,
    name: res.statusCode === 200 ? (res.json() as { name?: string }).name : undefined,
  };
};

describe("Better Auth session cache across two servers", () => {
  it("a repeat request on either server skips Better Auth's session read", async () => {
    const f = await fleet();
    expect((await me(f.a, f.token)).status).toBe(200);
    const reads = f.db.reads();
    expect((await me(f.b, f.token)).status).toBe(200);
    expect((await me(f.a, f.token)).status).toBe(200);
    expect(f.db.reads()).toBe(reads);
    expect(f.cacheB.stats()).toMatchObject({ hits: 1, misses: 0, hitRatio: 1 });
  });

  it("sign-out on server A: server B refuses the token on its next request", async () => {
    const f = await fleet();
    expect((await me(f.b, f.token)).status).toBe(200);
    const out = await f.a.inject({
      method: "POST",
      url: "/api/auth/sign-out",
      headers: { authorization: `Bearer ${f.token}`, origin: ORIGIN },
    });
    expect(out.statusCode).toBe(200);
    expect((await me(f.b, f.token)).status).toBe(401);
    expect(f.cacheB.stats().staleRejected).toBe(1);
  });

  it("a session revoked outside any endpoint (internal adapter) is refused everywhere at once", async () => {
    const f = await fleet();
    expect((await me(f.b, f.token)).status).toBe(200);
    await (await f.authA.$context).internalAdapter.deleteSession(f.sessionToken);
    expect((await me(f.b, f.token)).status).toBe(401);
    expect((await me(f.a, f.token)).status).toBe(401);
  });

  it("a user change on server A is visible on server B's next request", async () => {
    const f = await fleet();
    expect((await me(f.b, f.token)).name).toBe("Alice");
    const ctx = await f.authA.$context;
    const session = await ctx.internalAdapter.findSession(f.sessionToken);
    await ctx.internalAdapter.updateUser(String(session?.user.id), { name: "Alice B" });
    expect((await me(f.b, f.token)).name).toBe("Alice B");
  });
});

describe("Better Auth session cache — refused wirings", () => {
  it("refuses a cache whose plugin is not on the Better Auth instance", () => {
    const cache = createBetterAuthSessionCache({ store: new MemoryCacheStore() });
    const auth = realAuth(sharedDatabase().factory);
    expect(() =>
      createBetterAuthAdapter({
        auth: auth as unknown as BetterAuthHandler,
        openapi: false,
        sessionCache: cache,
      }),
    ).toThrow(/plugin is not on the Better Auth instance/);
  });

  it("refuses secondaryStorage without storeSessionInDatabase (Better Auth skips its hooks)", () => {
    const cache = createBetterAuthSessionCache({ store: new MemoryCacheStore() });
    const auth = betterAuth({
      database: sharedDatabase().factory,
      baseURL: "http://localhost:4000",
      secret: "session-cache-test-secret-0123456789abcdef",
      secondaryStorage: { get: async () => null, set: async () => {}, delete: async () => {} },
      plugins: [cache.plugin as never],
    });
    expect(() =>
      createBetterAuthAdapter({
        auth: auth as unknown as BetterAuthHandler,
        openapi: false,
        sessionCache: cache,
      }),
    ).toThrow(/storeSessionInDatabase/);
  });

  it("an in-process store declares memory durability (refused by the runtime audit under runtime: 'distributed')", () => {
    expect(createBetterAuthSessionCache({ store: new MemoryCacheStore() }).durability).toBe(
      "memory",
    );
    expect(
      createBetterAuthSessionCache({
        store: { name: "redis", get: () => undefined, set: () => {}, delete: () => {} },
      }).durability,
    ).toBe("shared");
  });

  it("a request without a credential is never cached; keys never contain the raw token", async () => {
    const { sessionCacheKey } = await import("../../src/auth/betterAuthSessionCache.js");
    expect(sessionCacheKey(new Headers())).toBeNull();
    expect(sessionCacheKey(new Headers({ cookie: "theme=dark" }))).toBeNull();
    const key = sessionCacheKey(
      new Headers({ cookie: "theme=dark; better-auth.session_token=abc.sig" }),
    );
    expect(key).toMatch(/^[0-9a-f]{64}$/);
    expect(
      sessionCacheKey(new Headers({ cookie: "better-auth.session_token=abc.sig; theme=light" })),
    ).toBe(key);
  });
});

describe("Better Auth session cache — a load that raced a revocation", () => {
  const session = (name: string) => ({
    user: { id: "u1", name },
    session: { id: "s1", userId: "u1", expiresAt: new Date(Date.now() + 3_600_000) },
  });
  const headers = new Headers({ authorization: "Bearer t1" });

  it("a change committed during the load: served once, never cached", async () => {
    const cache = createBetterAuthSessionCache({ store: new MemoryCacheStore() });
    let loads = 0;
    const first = await cache.read(headers, async () => {
      loads++;
      await cache.invalidateUser("u1"); // the revocation lands while the database read is in flight
      return session("old");
    });
    expect(first?.user.name).toBe("old");
    expect(cache.stats().writesSkipped).toBe(1);
    const second = await cache.read(headers, async () => {
      loads++;
      return session("new");
    });
    expect(second?.user.name).toBe("new");
    expect(loads).toBe(2);
  });

  it("a change after the write: the entry is refused on its next read, on any server", async () => {
    const store = new MemoryCacheStore();
    const a = createBetterAuthSessionCache({ store });
    const b = createBetterAuthSessionCache({ store });
    await a.read(headers, async () => session("old"));
    await b.invalidateUser("u1");
    expect((await a.read(headers, async () => session("new")))?.user.name).toBe("new");
    expect(a.stats().staleRejected).toBe(1);
  });

  it("invalidateAll reaches every user", async () => {
    const store = new MemoryCacheStore();
    const a = createBetterAuthSessionCache({ store });
    await a.read(headers, async () => session("old"));
    await createBetterAuthSessionCache({ store }).invalidateAll();
    expect((await a.read(headers, async () => session("new")))?.user.name).toBe("new");
  });
});
