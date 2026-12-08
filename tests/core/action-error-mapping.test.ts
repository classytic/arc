/**
 * An error thrown by an action handler maps exactly as the same error thrown on a CRUD route:
 * module `errorMappers` run, `details` survive, an unclassified 500 is masked.
 */

import { createMongooseAdapter } from "@classytic/mongokit/adapter";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { defineResource } from "../../src/core/defineResource.js";
import { createApp, defineModule } from "../../src/factory/index.js";
import { allowPublic } from "../../src/permissions/index.js";
import { defineErrorMapper } from "../../src/utils/defineErrorMapper.js";
import { ArcError, ValidationError } from "../../src/utils/errors.js";
import {
  createMockModel,
  createMockRepository,
  setupTestDatabase,
  teardownTestDatabase,
} from "../setup.js";

class TableError extends Error {
  constructor(
    message: string,
    readonly tableId: string,
  ) {
    super(message);
    this.name = "TableError";
  }
}

const tableMapper = defineErrorMapper<TableError>({
  type: TableError,
  toResponse: (err) => ({
    status: 409,
    code: "dining.table_occupied",
    message: err.message,
    details: [{ path: "tableId", code: "occupied", message: `table ${err.tableId} is occupied` }],
  }),
});

const SECRET = "mongodb://user:pw@internal-host/db";

let app: FastifyInstance;
let docId: string;
let nextError: unknown;

beforeAll(async () => {
  await setupTestDatabase();
  const Model = createMockModel("ActionErrorMapping");
  const repo = createMockRepository(Model) as { create: (...args: unknown[]) => Promise<unknown> };
  const [doc] = await Model.create([{ name: "fixture" }]);
  docId = String(doc._id);
  repo.create = async () => {
    throw nextError;
  };

  const resource = defineResource({
    name: "seat",
    prefix: "/seats",
    adapter: createMongooseAdapter({ model: Model, repository: repo as never }),
    permissions: {
      list: allowPublic(),
      get: allowPublic(),
      create: allowPublic(),
      update: allowPublic(),
      delete: allowPublic(),
    },
    actions: {
      fail: {
        handler: async () => {
          throw nextError;
        },
        permissions: allowPublic(),
      },
    },
  });

  app = await createApp({
    underPressure: false,
    auth: false,
    logger: false,
    errorHandler: { includeStack: false, exposeInternalMessages: false },
    modules: [defineModule({ name: "dining", errorMappers: [tableMapper], resources: [resource] })],
  });
  await app.ready();
});

afterAll(async () => {
  await app?.close();
  await teardownTestDatabase();
});

async function both(error: unknown) {
  nextError = error;
  const crud = await app.inject({ method: "POST", url: "/seats", payload: { name: "x" } });
  const action = await app.inject({
    method: "POST",
    url: `/seats/${docId}/action`,
    payload: { action: "fail" },
  });
  const strip = (body: Record<string, unknown>) => {
    const { correlationId: _c, ...rest } = body;
    return rest;
  };
  return {
    crud: { status: crud.statusCode, body: strip(crud.json()) },
    action: { status: action.statusCode, body: strip(action.json()) },
  };
}

describe("action errors take the app error handler", () => {
  it("a module-mapped domain error returns the mapper's status, code and details", async () => {
    const { crud, action } = await both(new TableError("table is taken", "T4"));
    expect(action.status).toBe(409);
    expect(action.body).toEqual({
      code: "dining.table_occupied",
      message: "table is taken",
      status: 409,
      details: [{ path: "tableId", code: "occupied", message: "table T4 is occupied" }],
    });
    expect(action).toEqual(crud);
  });

  it("an unmapped plain Error returns the CRUD 500 shape, message masked", async () => {
    const { crud, action } = await both(new Error(SECRET));
    expect(action.status).toBe(500);
    expect(action.body).toEqual({
      code: "arc.internal_error",
      message: "Internal Server Error",
      status: 500,
    });
    expect(action).toEqual(crud);
  });

  it("an ArcError passes through unchanged, subclasses and details included", async () => {
    const plain = await both(
      new ArcError("payment refused", { code: "pay.refused", statusCode: 402 }),
    );
    expect(plain.action).toEqual({
      status: 402,
      body: { code: "pay.refused", message: "payment refused", status: 402 },
    });
    expect(plain.action).toEqual(plain.crud);

    const sub = await both(new ValidationError("bad split", [{ field: "covers", message: "> 0" }]));
    expect(sub.action.status).toBe(400);
    expect(sub.action.body.details).toBeDefined();
    expect(sub.action).toEqual(sub.crud);
  });
});
