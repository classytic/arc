/**
 * bootModuleApp — the module-composability proof harness.
 *
 * Boots a REAL arc app around one or more modules on an in-memory
 * MongoDB, and returns the app + connection + a one-call teardown. This
 * is the contract the arc ecosystem tests against:
 *
 * > **If your module boots green in bootModuleApp, it composes** — in
 * > any host, monolith or split-service. The same suite should pass in
 * > both shapes.
 *
 * ```typescript
 * const t = await bootModuleApp(({ connection }) => [
 *   createAccountingModule({ connection, permissions }),
 * ]);
 * const res = await t.app.inject({ method: 'GET', url: '/accounting/accounts' });
 * await t.close();
 * ```
 *
 * Module thunks are supported INSIDE an array (`bootModuleApp([async () =>
 * createXModule(...)])`); a BARE function argument is always treated as
 * the context factory. Engines that need the DB boot inside a thunk or
 * the factory — the connection is live before module resolution starts.
 *
 * mongodb-memory-server + mongoose load lazily (dev-time fixtures — same
 * contract as `createTestApp`); `replset: true` boots a single-node
 * replica set for transactional kernels.
 */

import type { FastifyInstance } from "fastify";
import { createApp } from "../factory/createApp.js";
import type { ArcModuleInput, ArcPorts } from "../factory/module/index.js";
import { getModuleExports } from "../factory/module/index.js";
import type { CreateAppOptions } from "../factory/types/index.js";
import { resetAppData } from "./dataReset.js";
import {
  launchMongoMemory,
  stopOnProcessExit,
  sweepStaleMongoMemoryDirsOnce,
} from "./mongoMemoryTmp.js";
import { type TestActor, testActorAuth } from "./testActor.js";

/** Handed to a modules factory — the in-memory DB is live at call time. */
/**
 * A provisioned test database — what the `database` seam yields. Arc
 * core never names a driver: kits ship factories (`mongoMemoryDatabase`
 * is the built-in default; a sqlitekit/pgkit testkit ships its own) and
 * the connection flows through as an opaque generic.
 */
export interface TestDatabase<TConn = unknown> {
  /** Connection string, when the backend has one (informational). */
  uri: string;
  /** Driver connection handle passed to the modules factory. */
  connection: TConn;
  /**
   * Empty the database and keep its schema (indexes, collection options), so one booted app can
   * serve the next test file. Optional: `ModuleTestApp.reset()` refuses when the factory has none.
   */
  reset?(): Promise<void>;
  /** Stop/disconnect everything this factory started. MUST be idempotent-safe to call once. */
  teardown(): Promise<void>;
}

/** The DB-provisioning seam — `bootModuleApp({ database })`. */
export type TestDatabaseFactory<TConn = unknown> = (opts: {
  replset?: boolean;
}) => Promise<TestDatabase<TConn>>;

export interface TestkitContext<TConn = unknown> {
  /** The provisioned database's connection string. */
  uri: string;
  /**
   * Driver connection handle (the default factory yields mongoose's
   * DEFAULT connection). Generic so DB-typed wrappers assert the driver
   * type ONCE: `bootModuleApp<Connection>(...)`. Arc core stays DB-agnostic.
   */
  connection: TConn;
}

export type BootModulesInput<TConn = unknown> =
  | ArcModuleInput
  | readonly ArcModuleInput[]
  | ((
      ctx: TestkitContext<TConn>,
    ) =>
      | ArcModuleInput
      | readonly ArcModuleInput[]
      | Promise<ArcModuleInput | readonly ArcModuleInput[]>);

export interface BootModuleAppOptions<TConn = unknown> {
  /**
   * DB provisioner. Default: `mongoMemoryDatabase` (in-memory MongoDB —
   * lazy devDep imports, nothing Mongo touches arc's runtime). Kits for
   * other stores inject their own factory here; the rest of the harness
   * (module resolution, app boot, teardown ordering) is DB-agnostic.
   */
  database?: TestDatabaseFactory<TConn>;
  /** Single-node replica set (transactions). Default: standalone. Passed to the database factory. */
  replset?: boolean;
  /**
   * Extra `createApp` options merged over the testing defaults
   * (`preset: 'testing'`, `auth: false`, `sensible: false` — utility
   * plugins stay off so the testkit is dependency-light; re-enable per
   * boot when a module genuinely exercises one).
   */
  app?: Partial<CreateAppOptions>;
  /**
   * Default actor for every injected request that carries no `x-test-actor` header.
   *
   * The harness boots with `auth: false`, so without this every request is
   * `PUBLIC_SCOPE` and role-gated routes answer 401 — correct, but it left tests with
   * no supported way to be somebody. See `testActor.ts` for why the seam lives in the
   * testing entrypoint and can never be reached from production.
   */
  actor?: TestActor;
  /** Host ports for the booted modules — typed and checked exactly as `createApp({ ports })`. */
  ports?: ArcPorts;
}

export interface ModuleTestApp<TConn = unknown> {
  app: FastifyInstance;
  /** The provisioned database's connection string. */
  uri: string;
  /** The mongoose `Connection` handed to the modules factory. */
  connection: TConn;
  /**
   * Typed module-export accessor — `t.exports<CatalogEngine>('catalog')`
   * instead of reaching through `(t.app as ...).arc.modules.catalog`.
   * Delegates to `getModuleExports` (throws with the registered-module
   * list when the name is unknown — same contract hosts get).
   */
  exports<TExports = unknown>(name: string): TExports;
  /**
   * Start the next test file on the same app: the database factory's `reset()` empties the data
   * (indexes kept), then every module's `onDataReset` drops in-memory state derived from it.
   */
  reset(): Promise<void>;
  /** Close app → disconnect mongoose → stop the in-memory server. Idempotent. */
  close(): Promise<void>;
}

/**
 * The built-in DB factory: in-memory MongoDB via lazy devDep imports.
 * Everything Mongo-specific about the harness lives HERE — the harness
 * itself is driver-blind and any kit can replace this via `database`.
 */
export async function mongoMemoryDatabase(opts: {
  replset?: boolean;
}): Promise<TestDatabase<unknown>> {
  let mms: typeof import("mongodb-memory-server");
  try {
    mms = await import("mongodb-memory-server");
  } catch {
    throw new Error(
      "[arc-testing] bootModuleApp's default database is in-memory MongoDB — install " +
        "'mongodb-memory-server' + 'mongoose' as devDependencies, or inject your own " +
        "`database` factory for a different store",
    );
  }
  // Data dirs abandoned by killed or crashed runs: swept once per process in
  // the background, never a live server's (see mongoMemoryTmp.ts).
  void sweepStaleMongoMemoryDirsOnce();
  // `launchMongoMemory`, not `create()`: stop always cleans up (also after a
  // failed start), `TEST_MONGO_TMPDIR` is honoured, and the server is stopped
  // when the process exits or is interrupted before teardown.
  // Cache capped: mongod otherwise sizes it at half the machine's RAM (dev-infra README).
  const cacheArgs = ["--wiredTigerCacheSizeGB", "0.25"];
  const launched = opts.replset
    ? await launchMongoMemory(mms.MongoMemoryReplSet, "replset", {
        replSet: { count: 1, args: cacheArgs },
      })
    : await launchMongoMemory(mms.MongoMemoryServer, "standalone", {
        instance: { args: cacheArgs },
      });
  const untrack = stopOnProcessExit(launched);
  const uri = launched.server.getUri();

  // Own the DEFAULT connection — kernels and models register against it
  // (`mongoose.model()`, engines defaulting to `mongoose.connection`), so a
  // named `createConnection` would boot an app whose models point at a
  // different (unconnected) database. A prior suite's connection would leak
  // state (and mongoose models) across boots — disconnect first.
  const mongoose = (await import("mongoose")).default;
  if (mongoose.connection.readyState !== 0) await mongoose.disconnect();
  await mongoose.connect(uri);
  // Owning the default connection includes its MODEL REGISTRY: models
  // persist across disconnect/connect, so a second boot in the same file
  // (e.g. testing a module's `only:` selector) would collide on every
  // kernel model ("model X already exists"). Each boot starts clean —
  // engines re-register their models during the factory anyway.
  mongoose.connection.deleteModel(/.*/);

  return {
    uri,
    connection: mongoose.connection,
    reset: () => emptyMongoDatabase(mongoose.connection),
    teardown: async () => {
      if (mongoose.connection.readyState !== 0) {
        await mongoose.disconnect().catch(() => undefined);
      }
      untrack();
      await launched.stop().catch(() => undefined);
    },
  };
}

/**
 * Empty every collection of a mongoose connection's database, keeping indexes: `deleteMany`, never
 * `drop` — a dropped collection loses the unique indexes that fence duplicates, and the app built
 * them once at boot. `system.*` belongs to the server.
 */
async function emptyMongoDatabase(connection: {
  db?: {
    listCollections(
      filter: object,
      opts: { nameOnly: boolean },
    ): { toArray(): Promise<{ name: string; type?: string }[]> };
    collection(name: string): { deleteMany(filter: object): Promise<unknown> };
  };
}): Promise<void> {
  const db = connection.db;
  if (!db) throw new Error("[arc-testing] reset: the connection is not open");
  const collections = await db.listCollections({}, { nameOnly: true }).toArray();
  await Promise.all(
    collections
      .filter((c) => !c.name.startsWith("system.") && c.type !== "view")
      .map((c) => db.collection(c.name).deleteMany({})),
  );
}

export async function bootModuleApp<TConn = unknown>(
  modules: BootModulesInput<TConn>,
  options: BootModuleAppOptions<TConn> = {},
): Promise<ModuleTestApp<TConn>> {
  // Default: Mongo (arc's historical testing default). The cast is the one
  // documented boundary — the default factory's connection is mongoose's
  // default connection; DB-typed wrappers pin TConn themselves.
  const provision = options.database ?? (mongoMemoryDatabase as TestDatabaseFactory<TConn>);
  const db = await provision({ replset: options.replset ?? false });

  const ctx: TestkitContext<TConn> = {
    uri: db.uri,
    connection: db.connection,
  };
  // A bare function is ALWAYS the context factory; thunks ride inside arrays.
  // Sync or ASYNC — engine creation is usually async, so factories are too.
  const resolved = typeof modules === "function" ? await modules(ctx) : modules;
  const list = Array.isArray(resolved) ? resolved : [resolved as ArcModuleInput];

  let app: FastifyInstance;
  try {
    app = await createApp({
      preset: "testing",
      /**
       * The test actor is arc's AUTHENTICATOR rather than a bolted-on hook, so the scope
       * lands at the phase the rest of the pipeline expects — tenant filtering and
       * permission checks then behave exactly as they do in production.
       *
       * This replaces the old `auth: false`. The authenticator is inert for a request
       * carrying no `x-test-actor` header and no configured default, so a suite that
       * never mentions an actor behaves as it did before. `options.app` still wins, so a
       * suite exercising real auth can override it.
       */
      auth: testActorAuth(options.actor),
      sensible: false,
      ...options.app,
      ...(options.ports ? { ports: options.ports } : {}),
      modules: list,
    });
    await app.ready();
  } catch (err) {
    // A throwing boot must not leave the DB running — hung test processes
    // are worse than the failure itself.
    await db.teardown().catch(() => undefined);
    throw err;
  }

  let closed = false;
  return {
    app,
    uri: db.uri,
    connection: db.connection,
    exports: <TExports = unknown>(name: string) => getModuleExports<TExports>(app, name),
    reset: async () => {
      if (!db.reset) {
        throw new Error(
          "[arc-testing] reset(): this database factory cannot reset — give its TestDatabase a reset() " +
            "that empties the data and keeps the schema, or boot a fresh app per file",
        );
      }
      await db.reset();
      await resetAppData(app);
    },
    close: async () => {
      if (closed) return;
      closed = true;
      await app.close().catch(() => undefined);
      await db.teardown().catch(() => undefined);
    },
  };
}
