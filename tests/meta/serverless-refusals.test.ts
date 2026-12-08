import { MemoryOutboxStore } from "@classytic/primitives/memory-outbox";
import Fastify from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "../../src/factory/createApp.js";
import { toFetchHandler } from "../../src/factory/edge.js";
import { ARC_ERROR_CATALOG } from "../../src/meta/errorCatalog.js";
import { createOutboxAdminModule } from "../../src/outbox-admin/module.js";
import { requirePlatformRole } from "../../src/permissions/index.js";
import { ensureAfterResponse } from "../../src/utils/afterResponse.js";
import { ArcBootError } from "../../src/utils/bootError.js";

const closers: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  while (closers.length) await closers.pop()?.();
});

function expectCoded(fn: () => unknown, code: string): void {
  let caught: unknown;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(ArcBootError);
  expect((caught as ArcBootError).code).toBe(code);
  expect(ARC_ERROR_CATALOG[code]).toBeDefined();
}

describe("serverless refusals carry a catalogued code", () => {
  it("a second platform waitUntil on an installed seam", async () => {
    const app = Fastify();
    closers.push(() => app.close());
    ensureAfterResponse(app);
    expectCoded(
      () => ensureAfterResponse(app, { waitUntil: () => {} }),
      "after-response-platform-mismatch",
    );
  });

  it("toFetchHandler afterResponse 'waitUntil' with no platform waitUntil", async () => {
    const app = await createApp({ preset: "testing", logger: false, auth: false });
    closers.push(() => app.close());
    const handler = toFetchHandler(app, { afterResponse: "waitUntil" });
    const err = await handler(new Request("http://x/health")).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ArcBootError);
    expect((err as ArcBootError).code).toBe("fetch-wait-until-missing");
    expect(ARC_ERROR_CATALOG["fetch-wait-until-missing"]).toBeDefined();
  });

  it("an outbox drain route with neither secret nor verify", () => {
    expectCoded(
      () =>
        createOutboxAdminModule({
          store: new MemoryOutboxStore() as never,
          permissions: { view: requirePlatformRole("platform-ops") },
          drain: { secret: "" },
        }),
      "outbox-drain-unguarded",
    );
  });
});

describe("rate-limit store refusals carry a catalogued code", () => {
  const primary = () => ({ incr: () => {}, child: () => primary() }) as never;
  const log = { warn() {}, error() {}, info() {} } as never;

  it("a non-positive timing option", async () => {
    const { createFallbackStore } = await import("../../src/factory/security/rateLimitStore.js");
    expectCoded(
      () => createFallbackStore(primary, { log, timeoutMs: 0 }),
      "rate-limit-option-invalid",
    );
  });

  it("a fleetSize that is not a positive integer", async () => {
    const { createFallbackStore } = await import("../../src/factory/security/rateLimitStore.js");
    expectCoded(
      () => createFallbackStore(primary, { log, fleetSize: 0 }),
      "rate-limit-option-invalid",
    );
  });

  it("an unknown onOutage mode", async () => {
    const { createFallbackStore } = await import("../../src/factory/security/rateLimitStore.js");
    expectCoded(
      () => createFallbackStore(primary, { log, onOutage: "panic" as never }),
      "rate-limit-option-invalid",
    );
  });
});
