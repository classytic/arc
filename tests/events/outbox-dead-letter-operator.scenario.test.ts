/**
 * A dead letter is an operator's decision, made in the running app: an event whose handler
 * always throws dead-letters with an alert, the next boot succeeds and reports it (count and
 * event types), the admin list shows it, a retry after the fix delivers it, and a discard
 * takes it off the worklist with a reason.
 */
import { MemoryOutboxStore } from "@classytic/primitives/memory-outbox";
import { describe, expect, it, vi } from "vitest";
import { createEvent, MemoryEventTransport } from "../../src/events/EventTransport.js";
import { createOutboxModule, type OutboxModuleExports } from "../../src/events/outbox-module.js";
import { withRetry } from "../../src/events/retry.js";
import { createApp } from "../../src/factory/index.js";
import { createOutboxAdminModule } from "../../src/outbox-admin/module.js";
import { allowPublic } from "../../src/permissions/index.js";

const silent = { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() };

function harness(wrap: <T>(handler: T) => T = (handler) => handler) {
  const store = new MemoryOutboxStore();
  let broken = true;
  const delivered: unknown[] = [];
  const transport = new MemoryEventTransport({ logger: silent, onHandlerError: "throw" });
  const post = async (e: { payload: unknown }) => {
    if (broken) throw new Error("the period is sealed");
    delivered.push(e.payload);
  };
  void transport.subscribe("ledger:*", wrap(post));
  const lines: string[] = [];
  const boot = () =>
    createApp({
      underPressure: false,
      auth: false,
      logger: { level: "info", stream: { write: (s: string) => void lines.push(s) } },
      arcPlugins: { events: { singleProcess: true } },
      modules: [
        createOutboxModule({
          store,
          transport,
          relayEveryMs: 60_000,
          runOnStart: false,
          bootCheck: "refuse",
          failurePolicy: ({ attempts }) => (attempts >= 2 ? { deadLetter: true } : {}),
        }),
        createOutboxAdminModule({
          store,
          permissions: { view: allowPublic() },
          allowUnverifiedOperatorPermission: true,
        }),
      ],
    });
  const logged = (marker: string) =>
    lines.map((l) => JSON.parse(l) as Record<string, unknown>).filter((l) => l.marker === marker);
  const fix = (): void => {
    broken = false;
  };
  return { store, boot, logged, delivered, fix };
}

describe("a dead letter waits for the operator, never for a restart", () => {
  it("alerts when it dead-letters, boots with the alert, lists it, and retries it after the fix", async () => {
    const h = harness();
    const first = await h.boot();
    await first.ready();
    await h.store.save(createEvent("ledger:post", { entry: "e-1" }));
    const outbox = first.arc.modules.outbox as OutboxModuleExports;
    await outbox.relay.relayBatch();
    await outbox.relay.relayBatch();
    expect(h.logged("OUTBOX_DEAD_LETTERED")).toEqual([
      expect.objectContaining({ outbox: "outbox", eventType: "ledger:post", attempts: 2 }),
    ]);
    await first.close();

    // The next boot (bootCheck 'refuse') starts and reports what waits for a decision.
    const second = await h.boot();
    await expect(second.ready()).resolves.toBeDefined();
    expect(h.logged("OUTBOX_UNDELIVERED_AT_BOOT")).toEqual([
      expect.objectContaining({
        outbox: "outbox",
        deadLetter: 1,
        deadLetterTypes: { "ledger:post": 1 },
      }),
    ]);

    const list = await second.inject({ method: "GET", url: "/admin/outbox/dead-letter" });
    expect(list.json()).toMatchObject({ count: 1, events: [{ event: { type: "ledger:post" } }] });
    const [listed] = (list.json() as { events: Array<{ event: { meta: { id: string } } }> }).events;
    const id = listed?.event.meta.id ?? "";

    h.fix();
    const retried = await second.inject({
      method: "POST",
      url: `/admin/outbox/dead-letter/${id}/replay`,
    });
    expect(retried.statusCode, retried.body).toBe(200);
    expect(h.delivered).toEqual([{ entry: "e-1" }]);
    expect(await h.store.countByStatus("dead_letter")).toBe(0);
    await second.close();
  });

  it("a retrying subscriber's dead letter names the handler's own error before the wrapper's text", async () => {
    const h = harness(
      (handler) =>
        withRetry(handler as never, { maxRetries: 1, backoffMs: 1, logger: silent }) as never,
    );
    const app = await h.boot();
    await app.ready();
    await h.store.save(createEvent("ledger:post", { entry: "e-3" }));
    const outbox = app.arc.modules.outbox as OutboxModuleExports;
    await outbox.relay.relayBatch();
    await outbox.relay.relayBatch();
    const [dead] = await h.store.getDeadLettered(10);
    expect(dead?.error?.message).toMatch(
      /failed for ledger:post: the period is sealed — .*no dead-letter sink/,
    );
    await app.close();
  });

  it("a discard needs a reason and takes the event off the worklist", async () => {
    const h = harness();
    const app = await h.boot();
    await app.ready();
    await h.store.save(createEvent("ledger:post", { entry: "e-2" }));
    const outbox = app.arc.modules.outbox as OutboxModuleExports;
    await outbox.relay.relayBatch();
    await outbox.relay.relayBatch();
    const [dead] = await h.store.getDeadLettered(10);
    const id = dead?.event.meta.id ?? "";

    const noReason = await app.inject({
      method: "POST",
      url: `/admin/outbox/dead-letter/${id}/discard`,
      payload: {},
    });
    expect(noReason.statusCode).toBe(400);
    const discarded = await app.inject({
      method: "POST",
      url: `/admin/outbox/dead-letter/${id}/discard`,
      payload: { reason: "posted by hand as JE-104" },
    });
    expect(discarded.statusCode, discarded.body).toBe(200);
    expect(discarded.json()).toMatchObject({ eventId: id, discarded: true });
    expect(await h.store.countByStatus("dead_letter")).toBe(0);
    expect(h.logged("OUTBOX_DEAD_LETTER_DISCARDED")).toEqual([
      expect.objectContaining({
        eventId: id,
        eventType: "ledger:post",
        reason: "posted by hand as JE-104",
      }),
    ]);
    const again = await app.inject({
      method: "POST",
      url: `/admin/outbox/dead-letter/${id}/discard`,
      payload: { reason: "x" },
    });
    expect(again.statusCode).toBe(404);
    expect(h.delivered).toEqual([]);
    await app.close();
  });
});
