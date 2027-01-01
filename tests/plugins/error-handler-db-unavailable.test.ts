/**
 * A lost database primary is a transient outage, not a server defect.
 *
 * Load lab I2b (IMS, 2026-12-09): killing the Mongo primary under load gave 21 generic HTTP 500s
 * in the second before the election finished. The request was fine; the same request a moment
 * later succeeded. A raw driver error that reaches the handler (a route that bypassed the
 * repository) now answers 503 `arc.service_unavailable` with `Retry-After`, logged at warn, and
 * never wires the driver's message (hosts, replica-set names). A mongokit-translated 503
 * (`service_unavailable` + `retryAfter`) keeps its code and gets the header the same way.
 */

import { createRequire } from "node:module";
import Fastify, { type FastifyInstance } from "fastify";
import mongoose from "mongoose";
import { afterEach, describe, expect, it } from "vitest";
import {
  DATABASE_UNAVAILABLE_RETRY_AFTER_SECONDS,
  defaultIsDatabaseUnavailableError,
  errorHandlerPlugin,
} from "../../src/plugins/index.js";

const {
  MongoNetworkError,
  MongoOperationTimeoutError,
  MongoServerError,
  MongoServerSelectionError,
} = mongoose.mongo;
// The driver exports this class as a type only, so the real one comes from its own file.
const { WaitQueueTimeoutError } = createRequire(import.meta.url)("mongodb/lib/cmap/errors.js") as {
  WaitQueueTimeoutError: new (message: string, address: string) => Error;
};

let app: FastifyInstance;
const logs: Array<{ level: number; msg?: string }> = [];

async function appThrowing(
  error: () => unknown,
  options: Parameters<typeof errorHandlerPlugin>[1] = {},
): Promise<FastifyInstance> {
  logs.length = 0;
  app = Fastify({
    logger: {
      level: "warn",
      stream: { write: (line: string) => void logs.push(JSON.parse(line)) },
    },
  });
  await app.register(errorHandlerPlugin, {
    includeStack: false,
    exposeInternalMessages: false,
    ...options,
  });
  app.get("/x", async () => {
    throw error();
  });
  await app.ready();
  return app;
}

const notPrimary = () =>
  new MongoServerError({
    message: "not primary on rs0/10.0.0.3:27017",
    code: 10107,
    codeName: "NotWritablePrimary",
  });

const poolExhausted = () =>
  new WaitQueueTimeoutError("Timed out while checking out a connection", "10.0.0.3:27017");

afterEach(async () => {
  await app?.close();
});

describe("a raw driver availability error", () => {
  it.each([
    [
      "no primary selectable",
      () => new MongoServerSelectionError("no primary on rs0/10.0.0.3:27017", {} as never),
    ],
    ["NotWritablePrimary", notPrimary],
    ["network drop", () => new MongoNetworkError("connection 4 to 10.0.0.3:27017 closed")],
    ["connection pool wait limit", poolExhausted],
    [
      "connection pool wait limit under `timeoutMS`",
      () => new MongoOperationTimeoutError("Timed out during checkout", { cause: poolExhausted() }),
    ],
    [
      "connection pool wait limit wrapped on `cause`",
      () => new Error("query failed", { cause: poolExhausted() }),
    ],
    ["wrapped by an ORM on `cause`", () => new Error("query failed", { cause: notPrimary() })],
  ])("%s → 503 arc.service_unavailable + Retry-After, logged at warn", async (_label, make) => {
    await appThrowing(make);
    const res = await app.inject({ method: "GET", url: "/x" });
    expect(res.statusCode).toBe(503);
    expect(res.json().code).toBe("arc.service_unavailable");
    expect(res.json().message).not.toContain("10.0.0.3");
    expect(res.headers["retry-after"]).toBe(String(DATABASE_UNAVAILABLE_RETRY_AFTER_SECONDS));
    expect(logs.some((l) => l.level >= 50)).toBe(false);
    expect(logs.some((l) => l.level === 40 && l.msg === "Service unavailable")).toBe(true);
  });

  it("a mongokit-translated 503 keeps its code and gets its Retry-After", async () => {
    await appThrowing(() =>
      Object.assign(new Error("Database temporarily unavailable; retry shortly"), {
        status: 503,
        code: "service_unavailable",
        retryAfter: 2,
      }),
    );
    const res = await app.inject({ method: "GET", url: "/x" });
    expect([res.statusCode, res.json().code, res.headers["retry-after"]]).toEqual([
      503,
      "service_unavailable",
      "2",
    ]);
  });

  it("a host can opt out (back to the 500 fallback)", async () => {
    await appThrowing(notPrimary, { isDatabaseUnavailableError: () => false });
    const res = await app.inject({ method: "GET", url: "/x" });
    expect(res.statusCode).toBe(500);
  });
});

describe("defaultIsDatabaseUnavailableError", () => {
  it("does not match a write conflict, a time limit, a duplicate key or a message", () => {
    const server = (code: number, codeName: string) =>
      new MongoServerError({ message: codeName, code, codeName });
    expect(defaultIsDatabaseUnavailableError(server(112, "WriteConflict"))).toBe(false);
    expect(defaultIsDatabaseUnavailableError(server(262, "ExceededTimeLimit"))).toBe(false);
    expect(defaultIsDatabaseUnavailableError(server(11000, "DuplicateKey"))).toBe(false);
    expect(
      defaultIsDatabaseUnavailableError(new Error("primary stepped down, network error")),
    ).toBe(false);
    // A non-Mongo error that happens to carry a small numeric code is not a Mongo state change.
    expect(defaultIsDatabaseUnavailableError(Object.assign(new Error("x"), { code: 7 }))).toBe(
      false,
    );
  });

  it("does not match a `timeoutMS` expiry whose command may have been sent", () => {
    expect(defaultIsDatabaseUnavailableError(new MongoOperationTimeoutError("Timed out"))).toBe(
      false,
    );
  });

  it("matches the RetryableWriteError label", () => {
    const err = new MongoServerError({ message: "x", code: 1, codeName: "InternalError" });
    err.addErrorLabel("RetryableWriteError");
    expect(defaultIsDatabaseUnavailableError(err)).toBe(true);
  });
});
