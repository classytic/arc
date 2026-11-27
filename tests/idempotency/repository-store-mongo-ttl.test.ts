/**
 * A repository-backed idempotency store on real MongoDB: the second request with the same key and
 * body replays the stored response, and the TTL index on `expiresAt` lets the server delete
 * expired rows. Runs on its own private server (`setupTestDatabase`), so the TTL monitor interval
 * it shortens is that server's alone.
 */

import { batchOperationsPlugin, methodRegistryPlugin, Repository } from "@classytic/mongokit";
import Fastify, { type FastifyInstance } from "fastify";
import mongoose from "mongoose";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { idempotencyPlugin } from "../../src/idempotency/idempotencyPlugin.js";
import { repositoryAsIdempotencyStore } from "../../src/idempotency/repository-idempotency-adapter.js";
import { setupTestDatabase, teardownTestDatabase } from "../setup.js";

const COLLECTION = "idem_mongo_ttl";

let app: FastifyInstance;
let hits = 0;

async function waitFor(
  check: () => Promise<boolean>,
  timeoutMs = 10_000,
  intervalMs = 250,
): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(`condition not met within ${timeoutMs}ms`);
}

const collection = () => {
  const db = mongoose.connection.db;
  if (!db) throw new Error("not connected");
  return db.collection<{ _id: string; result?: { statusCode?: number }; expiresAt?: Date }>(
    COLLECTION,
  );
};

beforeAll(async () => {
  await setupTestDatabase();
  // Private server: shortening the TTL monitor touches no other suite.
  await mongoose.connection.db?.admin().command({ setParameter: 1, ttlMonitorSleepSecs: 1 });

  const schema = new mongoose.Schema(
    {
      _id: { type: String, required: true },
      result: {
        statusCode: Number,
        headers: mongoose.Schema.Types.Mixed,
        body: mongoose.Schema.Types.Mixed,
        requestFingerprint: String,
      },
      lock: { requestId: String, expiresAt: Date },
      createdAt: { type: Date, required: true },
      expiresAt: { type: Date, required: true, expires: 0 },
    },
    { _id: false, collection: COLLECTION, strictQuery: false },
  );
  const model = (mongoose.models.IdemMongoTtl ||
    mongoose.model("IdemMongoTtl", schema)) as mongoose.Model<Record<string, unknown>>;
  await model.syncIndexes();
  const repository = new Repository(model, [methodRegistryPlugin(), batchOperationsPlugin()]);

  app = Fastify();
  await app.register(idempotencyPlugin, {
    enabled: true,
    ttlMs: 1_500,
    methods: ["POST"],
    store: repositoryAsIdempotencyStore(repository, 1_500),
    selfCheck: false,
  });
  app.post("/checkout", { preHandler: [app.idempotency.middleware] }, async (request) => {
    hits += 1;
    return { payload: request.body, hits };
  });
  await app.ready();
});

afterAll(async () => {
  await app?.close();
  await teardownTestDatabase();
});

const checkout = (key: string, payload: Record<string, unknown>) =>
  app.inject({ method: "POST", url: "/checkout", headers: { "idempotency-key": key }, payload });

describe("repository idempotency store on MongoDB", () => {
  it("replays the stored response for the same key and body", async () => {
    const payload = { amount: 100, items: [{ sku: "sku-1", qty: 1 }] };
    const first = await checkout("checkout-1", payload);
    expect(first.statusCode).toBe(200);
    expect(first.headers["x-idempotency-key"]).toBe("checkout-1");
    expect(first.json()).toMatchObject({ hits: 1 });

    const second = await checkout("checkout-1", payload);
    expect(second.statusCode).toBe(200);
    expect(second.headers["x-idempotency-replayed"]).toBe("true");
    expect(second.json()).toMatchObject({ hits: 1 });
    expect(hits).toBe(1);

    const stored = await collection().findOne({ _id: { $regex: "^checkout-1:" } });
    expect(stored?.result?.statusCode).toBe(200);
    expect(stored?.expiresAt).toBeInstanceOf(Date);
  });

  it("builds the TTL index, and MongoDB deletes expired rows", async () => {
    const indexes = await collection().indexes();
    expect(
      indexes.some((index) => index.key?.expiresAt === 1 && index.expireAfterSeconds === 0),
    ).toBe(true);

    const response = await checkout("checkout-ttl", { amount: 200 });
    expect(response.statusCode).toBe(200);
    expect(await collection().countDocuments({ _id: { $regex: "^checkout-ttl:" } })).toBe(1);

    await waitFor(
      async () => (await collection().countDocuments({ _id: { $regex: "^checkout-ttl:" } })) === 0,
    );
  });
});
