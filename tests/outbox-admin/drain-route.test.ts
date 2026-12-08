/**
 * The scheduled drain route (Vercel Cron, Cloud Scheduler): a serverless deployment runs
 * `role: 'api'`, so no timer relays its outbox; this route does, behind a secret.
 */
import { MemoryOutboxStore } from "@classytic/primitives/memory-outbox";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createEvent, MemoryEventTransport } from "../../src/events/EventTransport.js";
import { createOutboxModule } from "../../src/events/outbox-module.js";
import { createApp } from "../../src/factory/index.js";
import { createOutboxAdminModule } from "../../src/outbox-admin/module.js";
import { requirePlatformRole } from "../../src/permissions/index.js";

const silent = { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() };
const SECRET = "cron-secret-0123456789abcdef";
const apps: Array<{ close(): Promise<void> }> = [];
afterEach(async () => {
  while (apps.length) await apps.pop()?.close();
});

async function boot(drain: Record<string, unknown>, failing = false) {
  const store = new MemoryOutboxStore();
  const delivered: unknown[] = [];
  const transport = new MemoryEventTransport({ logger: silent, onHandlerError: "throw" });
  void transport.subscribe("order:*", async (e) => {
    if (failing) throw new Error("downstream down");
    delivered.push(e.payload);
  });
  const app = await createApp({
    underPressure: false,
    auth: false,
    logger: false,
    role: "api",
    arcPlugins: { events: { singleProcess: true } },
    modules: [
      createOutboxModule({ store, transport, bootCheck: false }),
      createOutboxAdminModule({
        store,
        permissions: { view: requirePlatformRole("platform-ops") },
        drain,
      }),
    ],
  });
  apps.push(app);
  await app.ready();
  await store.save(createEvent("order:placed", { id: "o-1" }));
  return { app, store, delivered };
}

describe("outbox-admin drain route", () => {
  it("refuses without the secret and drains nothing", async () => {
    const { app, delivered } = await boot({ secret: SECRET });
    const none = await app.inject({ method: "GET", url: "/admin/outbox/drain" });
    const wrong = await app.inject({
      method: "GET",
      url: "/admin/outbox/drain",
      headers: { authorization: "Bearer not-the-secret" },
    });
    expect(none.statusCode).toBe(401);
    expect(wrong.statusCode).toBe(401);
    expect(delivered).toEqual([]);
  });

  it("drains with the secret and answers 200 once nothing is left", async () => {
    const { app, delivered } = await boot({ secret: SECRET });
    const res = await app.inject({
      method: "GET",
      url: "/admin/outbox/drain",
      headers: { authorization: `Bearer ${SECRET}` },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ drained: { relayed: 1 }, health: { pending: 0 } });
    expect(delivered).toEqual([{ id: "o-1" }]);
  });

  it("answers 503 while events are left", async () => {
    const { app } = await boot({ secret: SECRET }, true);
    const res = await app.inject({
      method: "POST",
      url: "/admin/outbox/drain",
      headers: { authorization: `Bearer ${SECRET}` },
    });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({ health: { pending: 1 } });
  });

  it("accepts a verify function (Cloud Scheduler OIDC) instead of a secret", async () => {
    const { app, delivered } = await boot({
      verify: (req: { headers: Record<string, unknown> }) => req.headers["x-oidc"] === "ok",
    });
    const refused = await app.inject({ method: "GET", url: "/admin/outbox/drain" });
    expect(refused.statusCode).toBe(401);
    const ok = await app.inject({
      method: "GET",
      url: "/admin/outbox/drain",
      headers: { "x-oidc": "ok" },
    });
    expect(ok.statusCode).toBe(200);
    expect(delivered).toHaveLength(1);
  });

  it("refuses to build with neither a secret nor a verify function", () => {
    expect(() =>
      createOutboxAdminModule({
        store: new MemoryOutboxStore() as never,
        permissions: { view: requirePlatformRole("platform-ops") },
        drain: { secret: "" },
      }),
    ).toThrow(/drain/);
  });
});
