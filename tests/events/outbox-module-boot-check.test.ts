/**
 * The outbox boot check: at `ready`, the relay drains its backlog. An event left undelivered
 * (dead-lettered, pending, a drain past its deadline) never stops boot: it logs
 * `OUTBOX_UNDELIVERED_AT_BOOT` and keeps the readiness check red. Only a relay that cannot run or
 * be measured is `OUTBOX_RELAY_FAILED`, which `'refuse'` (the default outside production) fails
 * boot with. An explicit `bootCheck` always wins over the environment default.
 */
import { MemoryOutboxStore } from "@classytic/primitives/memory-outbox";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createEvent,
  type DomainEvent,
  type EventTransport,
  MemoryEventTransport,
} from "../../src/events/EventTransport.js";
import {
  createOutboxModule,
  type OutboxModuleExports,
  type OutboxModuleOptions,
} from "../../src/events/outbox-module.js";
import { createApp } from "../../src/factory/index.js";

const silent = { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() };
const brokerDown = (): EventTransport =>
  ({
    name: "down",
    publish: async (_e: DomainEvent) => {
      throw new Error("broker down");
    },
    subscribe: async () => () => {},
    close: async () => {},
  }) as unknown as EventTransport;

const env = process.env.NODE_ENV;
afterEach(() => {
  process.env.NODE_ENV = env;
});

async function boot(
  store: MemoryOutboxStore,
  opts: Partial<OutboxModuleOptions>,
  lines: string[] = [],
) {
  const app = await createApp({
    underPressure: false,
    auth: false,
    logger: { level: "error", stream: { write: (s: string) => void lines.push(s) } },
    arcPlugins: { events: { singleProcess: true } },
    modules: [createOutboxModule({ store, relayEveryMs: 60_000, ...opts })],
  });
  return app;
}

describe("createOutboxModule — boot check", () => {
  it("delivers the backlog before the app is ready", async () => {
    const store = new MemoryOutboxStore();
    await store.save(createEvent("order:created", { n: 1 }));
    const transport = new MemoryEventTransport({ logger: silent });
    const seen: unknown[] = [];
    await transport.subscribe("order:*", async (e) => void seen.push(e.payload));
    const app = await boot(store, { transport, runOnStart: false });
    await app.ready();
    expect(seen).toEqual([{ n: 1 }]);
    const reading = await (app.arc.modules.outbox as OutboxModuleExports).health();
    expect([reading.pending, reading.deadLetter]).toEqual([0, 0]);
    await app.close();
  });

  const undelivered = (lines: string[]) =>
    lines
      .map((l) => JSON.parse(l) as Record<string, unknown>)
      .filter((l) => l.marker === "OUTBOX_UNDELIVERED_AT_BOOT");

  it("boots outside production with an undeliverable event, and reports it", async () => {
    const store = new MemoryOutboxStore();
    await store.save(createEvent("order:created", {}));
    const lines: string[] = [];
    const app = await boot(store, { transport: brokerDown(), runOnStart: false }, lines);
    await expect(app.ready()).resolves.toBeDefined();
    expect(undelivered(lines)).toEqual([
      expect.objectContaining({ outbox: "outbox", pending: 1, deadLetter: 0, deadLetterTypes: {} }),
    ]);
    await app.close();
  });

  it("boots outside production with a dead-lettered event, and reports its type", async () => {
    const store = new MemoryOutboxStore();
    await store.save(createEvent("order:created", {}));
    const lines: string[] = [];
    const app = await boot(
      store,
      { transport: brokerDown(), runOnStart: false, failurePolicy: () => ({ deadLetter: true }) },
      lines,
    );
    await expect(app.ready()).resolves.toBeDefined();
    expect(undelivered(lines)).toEqual([
      expect.objectContaining({
        pending: 0,
        deadLetter: 1,
        deadLetterTypes: { "order:created": 1 },
      }),
    ]);
    await app.close();
  });

  it("refuses boot outside production when the store cannot be measured", async () => {
    const store = Object.assign(new MemoryOutboxStore(), { countByStatus: undefined });
    const app = await boot(store, {
      transport: new MemoryEventTransport({ logger: silent }),
      runOnStart: false,
    });
    await expect(app.ready()).rejects.toMatchObject({
      code: "OUTBOX_RELAY_FAILED",
      message: expect.stringContaining("countByStatus"),
    });
    await app.close().catch(() => {});
  });

  it("refuses boot outside production when the relay cannot claim from the store", async () => {
    const store = new MemoryOutboxStore();
    await store.save(createEvent("order:created", {}));
    const unreachable = async (): Promise<never> => {
      throw new Error("outbox collection is not reachable");
    };
    const broken = Object.assign(store, {
      claimPendingFenced: unreachable,
      claimPending: unreachable,
      getPending: unreachable,
    });
    const app = await boot(broken, {
      transport: new MemoryEventTransport({ logger: silent }),
      runOnStart: false,
    });
    await expect(app.ready()).rejects.toMatchObject({ code: "OUTBOX_RELAY_FAILED" });
    await app.close().catch(() => {});
  });

  it("in production logs the marker, boots, and keeps the readiness check red until the boot backlog is delivered", async () => {
    process.env.NODE_ENV = "production";
    const store = new MemoryOutboxStore();
    await store.save(createEvent("order:created", {}));
    const lines: string[] = [];
    let down = true;
    const flaky = {
      name: "flaky",
      publish: async (_e: DomainEvent) => {
        if (down) throw new Error("broker down");
      },
      subscribe: async () => () => {},
      close: async () => {},
    } as unknown as EventTransport;
    const app = await boot(
      store,
      {
        transport: flaky,
        runOnStart: false,
        failurePolicy: () => ({}),
        health: { probeCacheMs: 0 },
      },
      lines,
    );
    await app.ready();
    await vi.waitFor(() =>
      expect(lines.join("\n")).toContain('"marker":"OUTBOX_UNDELIVERED_AT_BOOT"'),
    );
    const relayCheck = async () =>
      (
        (await app.inject({ method: "GET", url: "/_health/ready" })).json().checks as Array<{
          name: string;
          healthy: boolean;
        }>
      ).find((c) => c.name === "outbox.relay");
    // One fresh pending row is healthy by the lag rule; the logged boot failure keeps it red.
    expect(await relayCheck()).toMatchObject({ healthy: false });
    down = false;
    await (app.arc.modules.outbox as OutboxModuleExports).drain();
    expect(await relayCheck()).toMatchObject({ healthy: true });
    await app.close();
  });

  /** A transport whose publish waits until `release()`: a large backlog or a hung broker. */
  const stalled = () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const transport = {
      name: "stalled",
      publish: async (_e: DomainEvent) => gate,
      subscribe: async () => () => {},
      close: async () => {},
    } as unknown as EventTransport;
    return { transport, release };
  };

  it("in production a slow drain never holds ready(): boot resolves, the relay check stays red until it settles", async () => {
    process.env.NODE_ENV = "production";
    const store = new MemoryOutboxStore();
    await store.save(createEvent("order:created", {}));
    const { transport, release } = stalled();
    const app = await createApp({
      underPressure: false,
      auth: false,
      logger: false,
      pluginTimeout: 400,
      arcPlugins: { events: { singleProcess: true } },
      modules: [
        createOutboxModule({
          store,
          transport,
          relayEveryMs: 60_000,
          runOnStart: false,
          health: { probeCacheMs: 0 },
        }),
      ],
    });
    await expect(app.ready()).resolves.toBeDefined();
    const relayCheck = async () =>
      (
        (await app.inject({ method: "GET", url: "/_health/ready" })).json().checks as Array<{
          name: string;
          healthy: boolean;
        }>
      ).find((c) => c.name === "outbox.relay");
    expect(await relayCheck()).toMatchObject({ healthy: false });
    release();
    await (app.arc.modules.outbox as OutboxModuleExports).drain();
    expect(await relayCheck()).toMatchObject({ healthy: true });
    await app.close();
  });

  it("'refuse' bounds the drain below pluginTimeout and boots with the backlog reported, never a hook timeout", async () => {
    const store = new MemoryOutboxStore();
    await store.save(createEvent("order:created", {}));
    const { transport, release } = stalled();
    const lines: string[] = [];
    const app = await createApp({
      underPressure: false,
      auth: false,
      logger: { level: "error", stream: { write: (s: string) => void lines.push(s) } },
      pluginTimeout: 400,
      arcPlugins: { events: { singleProcess: true } },
      modules: [
        createOutboxModule({
          store,
          transport,
          relayEveryMs: 60_000,
          runOnStart: false,
          bootCheck: "refuse",
        }),
      ],
    });
    await expect(app.ready()).resolves.toBeDefined();
    expect(undelivered(lines)).toEqual([
      expect.objectContaining({ pending: 1, drainDeadlineMs: 320 }),
    ]);
    release();
    await app.close();
  });

  it("'refuse' boots and warns, coded, when the store is merely slow to report its backlog", async () => {
    const store = new MemoryOutboxStore();
    await store.save(createEvent("order:created", {}));
    // A slow store: every count waits until `answer()`, then answers truthfully.
    let answer!: () => void;
    const answered = new Promise<void>((r) => {
      answer = r;
    });
    const count = store.countByStatus.bind(store);
    const lagging = Object.assign(store, {
      countByStatus: async (...args: Parameters<MemoryOutboxStore["countByStatus"]>) => {
        await answered;
        return count(...args);
      },
    });
    const lines: string[] = [];
    const app = await createApp({
      underPressure: false,
      auth: false,
      logger: { level: "warn", stream: { write: (s: string) => void lines.push(s) } },
      pluginTimeout: 400,
      arcPlugins: { events: { singleProcess: true } },
      modules: [
        createOutboxModule({
          store: lagging,
          transport: new MemoryEventTransport({ logger: silent }),
          relayEveryMs: 60_000,
          health: { probeCacheMs: 0 },
          runOnStart: false,
          bootCheck: "refuse",
        }),
      ],
    });
    await expect(app.ready()).resolves.toBeDefined();
    expect(
      lines
        .map((l) => JSON.parse(l) as { code?: string })
        .filter((l) => l.code === "outbox-boot-check-timeout"),
    ).toEqual([expect.objectContaining({ outbox: "outbox", drainDeadlineMs: 320 })]);
    answer();
    const relayCheck = async () =>
      (
        (await app.inject({ method: "GET", url: "/_health/ready" })).json().checks as Array<{
          name: string;
          healthy: boolean;
        }>
      ).find((c) => c.name === "outbox.relay");
    // The boot drain delivered the backlog; once the store answers, the check reads it green.
    expect(await relayCheck()).toMatchObject({ healthy: true });
    await app.close();
  });

  it("a store read that never settles reads red, coded, and the next probe reads afresh", async () => {
    const store = new MemoryOutboxStore();
    let hung = false;
    const count = store.countByStatus.bind(store);
    const hanging = Object.assign(store, {
      countByStatus: (...args: Parameters<MemoryOutboxStore["countByStatus"]>) =>
        hung ? new Promise<never>(() => {}) : count(...args),
    });
    const lines: string[] = [];
    const app = await createApp({
      underPressure: false,
      auth: false,
      logger: { level: "warn", stream: { write: (s: string) => void lines.push(s) } },
      arcPlugins: { events: { singleProcess: true } },
      modules: [
        createOutboxModule({
          store: hanging,
          transport: new MemoryEventTransport({ logger: silent }),
          relayEveryMs: 60_000,
          runOnStart: false,
          bootCheck: false,
          health: { probeCacheMs: 0, probeTimeoutMs: 200 },
        }),
      ],
    });
    await app.ready();
    const relayCheck = async () =>
      (
        (await app.inject({ method: "GET", url: "/_health/ready" })).json().checks as Array<{
          name: string;
          healthy: boolean;
        }>
      ).find((c) => c.name === "outbox.relay");
    hung = true;
    expect(await relayCheck()).toMatchObject({ healthy: false });
    expect(
      lines
        .map((l) => JSON.parse(l) as { code?: string })
        .filter((l) => l.code === "outbox-readiness-read-timeout"),
    ).toEqual([expect.objectContaining({ outbox: "outbox", probeReadMs: 160 })]);
    hung = false;
    expect(await relayCheck()).toMatchObject({ healthy: true });
    await app.close();
  });

  it("an explicit bootCheck wins over the environment default", async () => {
    const store = new MemoryOutboxStore();
    await store.save(createEvent("order:created", {}));
    const off = await boot(store, { transport: brokerDown(), runOnStart: false, bootCheck: false });
    await expect(off.ready()).resolves.toBeDefined();
    await off.close();

    process.env.NODE_ENV = "production";
    const strict = await boot(
      Object.assign(new MemoryOutboxStore(), { countByStatus: undefined }),
      {
        transport: brokerDown(),
        runOnStart: false,
        bootCheck: "refuse",
      },
    );
    await expect(strict.ready()).rejects.toMatchObject({ code: "OUTBOX_RELAY_FAILED" });
    await strict.close().catch(() => {});
  });

  it("does not run where the relay is not mounted (role: 'api')", async () => {
    const store = new MemoryOutboxStore();
    await store.save(createEvent("order:created", {}));
    const app = await createApp({
      underPressure: false,
      auth: false,
      logger: false,
      role: "api",
      arcPlugins: { events: { singleProcess: true } },
      modules: [createOutboxModule({ store, transport: brokerDown(), relayEveryMs: 60_000 })],
    });
    await expect(app.ready()).resolves.toBeDefined();
    await app.close();
  });
});
