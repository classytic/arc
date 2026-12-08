/**
 * A resource's `defaultLimit` is the page size when the request names no limit: specific beats
 * general, so nothing upstream (parser, querystring schema default) may fill the global 20 first.
 */
import { createMongooseAdapter } from "@classytic/mongokit/adapter";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { defineResource } from "../../src/core/defineResource.js";
import { createApp } from "../../src/factory/createApp.js";
import { allowPublic } from "../../src/permissions/index.js";
import { ArcQueryParser } from "../../src/utils/queryParser.js";
import {
  createMockModel,
  createMockRepository,
  setupTestDatabase,
  teardownTestDatabase,
} from "../setup.js";

const PUBLIC = {
  list: allowPublic(),
  get: allowPublic(),
  create: allowPublic(),
  update: allowPublic(),
  delete: allowPublic(),
};

describe("resource defaultLimit", () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    await setupTestDatabase();
    const Small = createMockModel("DefaultLimitSmall");
    const Plain = createMockModel("DefaultLimitPlain");
    const Parsed = createMockModel("DefaultLimitParsed");
    const Both = createMockModel("DefaultLimitBoth");
    const docs = Array.from({ length: 30 }, (_, i) => ({ name: `n${i}` }));
    await Small.insertMany(docs);
    await Plain.insertMany(docs);
    await Parsed.insertMany(docs);
    await Both.insertMany(docs);
    app = await createApp({
      preset: "testing",
      logger: false,
      auth: false,
      resources: [
        defineResource({
          name: "small",
          prefix: "/small",
          adapter: createMongooseAdapter(Small, createMockRepository(Small)),
          defaultLimit: 5,
          permissions: PUBLIC,
        }),
        defineResource({
          name: "plain",
          prefix: "/plain",
          adapter: createMongooseAdapter(Plain, createMockRepository(Plain)),
          permissions: PUBLIC,
        }),
        defineResource({
          name: "parsed",
          prefix: "/parsed",
          adapter: createMongooseAdapter(Parsed, createMockRepository(Parsed)),
          queryParser: new ArcQueryParser({ defaultLimit: 7, maxLimit: 100 }),
          permissions: PUBLIC,
        }),
        defineResource({
          name: "both",
          prefix: "/both",
          adapter: createMongooseAdapter(Both, createMockRepository(Both)),
          queryParser: new ArcQueryParser({ defaultLimit: 7, maxLimit: 100 }),
          defaultLimit: 4,
          permissions: PUBLIC,
        }),
      ],
    });
    await app.ready();
  });

  afterAll(async () => {
    await app?.close();
    await teardownTestDatabase();
  });

  const count = async (url: string) => {
    const res = await app.inject({ method: "GET", url });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { data?: unknown[]; docs?: unknown[] };
    return (body.data ?? body.docs ?? []).length;
  };

  it("applies the resource's defaultLimit when the request names no limit", async () => {
    expect(await count("/small")).toBe(5);
  });

  it("a request's own limit still wins over the resource default", async () => {
    expect(await count("/small?limit=7")).toBe(7);
  });

  it("a resource without defaultLimit gets the global default (20)", async () => {
    expect(await count("/plain")).toBe(20);
  });

  it("a parser's own defaultLimit applies when the resource declares none", async () => {
    expect(await count("/parsed")).toBe(7);
  });

  it("the resource's defaultLimit outranks the parser's", async () => {
    expect(await count("/both")).toBe(4);
  });
});
