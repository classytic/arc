/** An MCP tool reports a thrown error as the HTTP error handler does. */

import Fastify from "fastify";
import mongoose from "mongoose";
import { afterEach, describe, expect, it } from "vitest";
import { toCallToolError } from "../../../src/integrations/mcp/tool-helpers.js";
import { errorHandlerPlugin } from "../../../src/plugins/index.js";
import { NotFoundError } from "../../../src/utils/errors.js";

const Thing = mongoose.model(
  "ToolErrorParityThing",
  new mongoose.Schema({ name: { type: String, required: true } }),
);

const errors: Array<[string, () => Error | Promise<Error>, string, number]> = [
  [
    "a malformed id",
    () => new mongoose.Error.CastError("ObjectId", "abc", "_id"),
    "arc.invalid_id",
    400,
  ],
  [
    "a missing field",
    () =>
      new Thing({}).validate().then(
        () => new Error("valid"),
        (e: Error) => e,
      ),
    "arc.validation_error",
    400,
  ],
  [
    "a duplicate key",
    () =>
      new mongoose.mongo.MongoServerError({
        message: "E11000",
        code: 11000,
        keyValue: { slug: "a" },
      }),
    "arc.conflict",
    409,
  ],
  [
    "a database that is not reachable",
    () => new mongoose.mongo.MongoNetworkError("connection to 10.0.0.3:27017 closed"),
    "arc.service_unavailable",
    503,
  ],
  [
    "a numeric statusCode with a domain code",
    () => Object.assign(new Error("Gone"), { statusCode: 404, code: "PURCHASE_NOT_FOUND" }),
    "PURCHASE_NOT_FOUND",
    404,
  ],
  ["an ArcError", () => new NotFoundError("Thing", "1"), "arc.not_found", 404],
  ["anything else", () => new Error("secret host name"), "arc.internal_error", 500],
];

const env = process.env.NODE_ENV;
afterEach(() => {
  process.env.NODE_ENV = env;
});

describe("toCallToolError", () => {
  it.each(errors)("%s", async (_label, make, code, status) => {
    process.env.NODE_ENV = "production";
    const app = Fastify({ logger: false });
    await app.register(errorHandlerPlugin);
    const error = await make();
    app.get("/", async () => {
      throw error;
    });
    const { correlationId: _id, ...http } = (await app.inject("/")).json();
    await app.close();

    const tool = toCallToolError(error);
    expect(tool).toMatchObject({ isError: true, structuredContent: { code, status } });
    expect(tool.structuredContent).toEqual(http);
    expect(JSON.stringify(tool)).not.toMatch(/secret|10\.0\.0\.3/);
  });

  it("shows an unexpected error's text in test and development", () => {
    process.env.NODE_ENV = "test";
    expect(toCallToolError(new Error("boom")).structuredContent).toMatchObject({ message: "boom" });
  });
});
