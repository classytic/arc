/**
 * Event-handler placement (`events/placement.ts`): on a broadcast transport under
 * `runtime: 'distributed'`, a side effect (`placement: 'once'`) runs in the side-effect role only,
 * a per-process handler (`'process'`) runs in every process, and an undeclared handler in an API
 * process is named at boot (or refuses it). Two apps share one broadcast bus, as an API replica
 * and a worker share Redis pub/sub.
 */

import type { DomainEvent, EventHandler, EventTransport } from "@classytic/primitives/events";
import { describe, expect, it } from "vitest";
import { decidePlacement, deliveryOf } from "../../src/events/placement.js";
import { createApp, defineModule } from "../../src/factory/index.js";

/** One broadcast bus several "processes" attach to: every subscriber in every process gets each event. */
function broadcastBus(delivery: "broadcast" | "competing" = "broadcast") {
  const subscribers: Array<{ pattern: string; handler: EventHandler }> = [];
  let next = 0;
  const transport = (): EventTransport & { delivery: string } => ({
    name: delivery === "broadcast" ? "test-pubsub" : "test-group",
    delivery,
    async publish(event: DomainEvent) {
      const matching = subscribers.filter((s) => s.pattern === event.type);
      if (delivery === "broadcast") {
        for (const s of matching) await s.handler(event);
      } else if (matching.length > 0) {
        await matching[next++ % matching.length]?.handler(event);
      }
    },
    async subscribe(pattern: string, handler: EventHandler) {
      const entry = { pattern, handler };
      subscribers.push(entry);
      return () => {
        const i = subscribers.indexOf(entry);
        if (i >= 0) subscribers.splice(i, 1);
      };
    },
  });
  return { transport };
}

/** Logs captured from the app's logger. */
function captureLogs() {
  const lines: Array<{ level: string; msg: string }> = [];
  const stream = {
    write(line: string) {
      const parsed = JSON.parse(line) as { level: number; msg: string };
      lines.push({
        level: parsed.level >= 50 ? "error" : parsed.level >= 40 ? "warn" : "info",
        msg: parsed.msg,
      });
    },
  };
  return { lines, logger: { level: "info", stream } };
}

function notifyModule(
  runs: Record<string, string[]>,
  proc: string,
  placement?: { send?: "once" | "process"; cache?: "once" | "process" },
) {
  return defineModule({
    name: "notify",
    eventHandlers: [
      {
        name: "notify.send",
        event: "incident.reported",
        ...(placement?.send ? { placement: placement.send } : {}),
        handler: async () => {
          runs.send = [...(runs.send ?? []), proc];
        },
      },
      {
        name: "notify.cache-refresh",
        event: "incident.reported",
        ...(placement?.cache ? { placement: placement.cache } : {}),
        handler: async () => {
          runs.cache = [...(runs.cache ?? []), proc];
        },
      },
    ],
  });
}

async function boot(
  bus: ReturnType<typeof broadcastBus>,
  role: "api" | "worker" | "all",
  module: ReturnType<typeof defineModule>,
  extra: Record<string, unknown> = {},
) {
  const logs = captureLogs();
  const app = await createApp({
    underPressure: false,
    auth: false,
    logger: logs.logger as never,
    runtime: "distributed",
    rateLimit: false,
    role,
    stores: { events: bus.transport() },
    arcPlugins: { gracefulShutdown: false },
    modules: [module],
    ...extra,
  } as never);
  await app.ready();
  return { app, logs };
}

describe("decidePlacement", () => {
  const ctx = (
    role: "api" | "worker" | "all",
    delivery: "broadcast" | "competing" | "local" = "broadcast",
    runtime: "memory" | "distributed" = "distributed",
  ) => ({
    role,
    delivery,
    runtime,
  });

  it("gates side effects by role only on a broadcast transport under a distributed runtime", () => {
    expect(decidePlacement("once", ctx("api"))).toEqual({
      subscribe: false,
      reason: "side-effect-elsewhere",
    });
    expect(decidePlacement("once", ctx("worker"))).toEqual({ subscribe: true });
    expect(decidePlacement("once", ctx("all"))).toEqual({ subscribe: true });
    expect(decidePlacement("once", ctx("api", "competing"))).toEqual({ subscribe: true });
    expect(decidePlacement("once", ctx("api", "broadcast", "memory"))).toEqual({ subscribe: true });
    expect(decidePlacement("process", ctx("api"))).toEqual({ subscribe: true });
  });

  it("notes an undeclared handler in a process that should not run side effects", () => {
    expect(decidePlacement(undefined, ctx("api"))).toEqual({
      subscribe: true,
      note: "undeclared-here",
    });
    expect(decidePlacement(undefined, ctx("worker"))).toEqual({ subscribe: true });
  });

  it("notes a per-process handler on a consumer-group transport", () => {
    expect(decidePlacement("process", ctx("api", "competing"))).toEqual({
      subscribe: true,
      note: "process-on-competing",
    });
  });

  it("honours custom side-effect roles", () => {
    expect(
      decidePlacement("once", { ...ctx("api"), options: { sideEffectRoles: ["api"] } }),
    ).toEqual({ subscribe: true });
    expect(
      decidePlacement("once", { ...ctx("all"), options: { sideEffectRoles: ["worker"] } }),
    ).toEqual({
      subscribe: false,
      reason: "side-effect-elsewhere",
    });
  });

  it("reads a transport's declared delivery, else its name", () => {
    expect(deliveryOf({ name: "custom", delivery: "competing" })).toBe("competing");
    expect(deliveryOf({ name: "redis" })).toBe("broadcast");
    expect(deliveryOf({ name: "redis-stream" })).toBe("competing");
    expect(deliveryOf({ name: "memory" })).toBe("local");
    expect(deliveryOf({ name: "kafka-bridge" })).toBe("unknown");
  });
});

describe("module event handlers across an API process and a worker on one broadcast bus", () => {
  it("a side effect runs once (in the worker); a cache handler runs in both processes", async () => {
    const bus = broadcastBus();
    const runs: Record<string, string[]> = {};
    const api = await boot(
      bus,
      "api",
      notifyModule(runs, "api", { send: "once", cache: "process" }),
    );
    const worker = await boot(
      bus,
      "worker",
      notifyModule(runs, "worker", { send: "once", cache: "process" }),
    );
    await api.app.events.publish("incident.reported", { id: 1 });
    expect(runs.send).toEqual(["worker"]);
    expect([...(runs.cache ?? [])].sort()).toEqual(["api", "worker"]);
    expect(
      api.logs.lines.some(
        (l) => l.level === "info" && l.msg.includes("1 side-effect event handler(s)"),
      ),
    ).toBe(true);
    expect(
      api.logs.lines.filter((l) => l.level === "warn" && l.msg.includes("declare no placement")),
    ).toHaveLength(0);
    await api.app.close();
    await worker.app.close();
  });

  it("undeclared handlers run in every process (the old behaviour) and the API process names them", async () => {
    const bus = broadcastBus();
    const runs: Record<string, string[]> = {};
    const api = await boot(bus, "api", notifyModule(runs, "api"));
    const worker = await boot(bus, "worker", notifyModule(runs, "worker"));
    await api.app.events.publish("incident.reported", { id: 1 });
    expect([...(runs.send ?? [])].sort()).toEqual(["api", "worker"]);
    const warning = api.logs.lines.find(
      (l) => l.level === "warn" && l.msg.includes("declare no placement"),
    );
    expect(warning?.msg).toContain("notify.send");
    expect(warning?.msg).toContain("notify.cache-refresh");
    expect(worker.logs.lines.some((l) => l.msg.includes("declare no placement"))).toBe(false);
    await api.app.close();
    await worker.app.close();
  });

  it("undeclared: 'error' refuses to boot an API process with an undeclared handler", async () => {
    const bus = broadcastBus();
    const runs: Record<string, string[]> = {};
    await expect(
      boot(bus, "api", notifyModule(runs, "api", { send: "once" }), {
        eventHandlerPlacement: { undeclared: "error" },
      }),
    ).rejects.toThrow(/notify\.cache-refresh/);
  });

  it("a memory runtime (one process) runs every handler, whatever its placement", async () => {
    const runs: Record<string, string[]> = {};
    const app = await createApp({
      underPressure: false,
      auth: false,
      logger: false,
      role: "api",
      arcPlugins: { gracefulShutdown: false },
      modules: [notifyModule(runs, "solo", { send: "once", cache: "process" })],
    });
    await app.ready();
    await app.events.publish("incident.reported", { id: 1 });
    expect(runs).toEqual({ send: ["solo"], cache: ["solo"] });
    await app.close();
  });

  it("a per-process handler on a consumer-group transport is named at boot", async () => {
    const bus = broadcastBus("competing");
    const runs: Record<string, string[]> = {};
    const api = await boot(
      bus,
      "api",
      notifyModule(runs, "api", { send: "once", cache: "process" }),
    );
    expect(
      api.logs.lines.some((l) => l.level === "warn" && l.msg.includes("consumer-group transport")),
    ).toBe(true);
    await api.app.close();
  });
});
