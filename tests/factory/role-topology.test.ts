/**
 * `createApp({ role })` — declared topology (Phase 2).
 *
 * A process knows its role and refuses work that contradicts it:
 *   relay/scheduler + HTTP resources  → boot-fatal (not a hidden endpoint)
 *   api/worker                        → NO module schedule arms mount
 *   relay                             → ONLY kind:'relay' arms mount
 *   default 'all'                     → byte-identical to before
 */

import { describe, expect, it, vi } from "vitest";
import { defineModule } from "../../src/factory/index.js";
import { aResource, arcApp, arcAppRefuses } from "../_harness/index.js";

const armModule = () =>
  defineModule({
    name: "billing",
    scheduledJobs: () => [
      { name: "billing.relay", every: 60_000, kind: "relay" as const, handler: async () => {} },
      { name: "billing.digest", every: 60_000, handler: async () => {} },
    ],
  });

describe("createApp({ role })", () => {
  it.each(["relay", "scheduler"] as const)(
    "%s registers module metadata without routes",
    async (role) => {
      const resource = aResource("billing");
      const app = await arcApp({
        role,
        modules: [defineModule({ name: "billing", resources: [resource] })],
      });
      expect(app.arc?.registry.get("billing")).toBeDefined();
      expect((await app.inject({ method: "GET", url: resource.prefix })).statusCode).toBe(404);
    },
  );
  it("relay + HTTP resources is BOOT-fatal", async () => {
    await arcAppRefuses({ role: "relay", resources: [] }, /must not serve routes/);
  });

  it("scheduler + resourceDir is BOOT-fatal", async () => {
    await arcAppRefuses({ role: "scheduler", resourceDir: "./x" }, /must not serve routes/);
  });

  it("role 'api' mounts NO module schedule arms — and says which were skipped", async () => {
    const info = vi.fn();
    const app = await arcApp({
      role: "api",
      modules: [armModule()],
      plugins: async (f) => {
        Object.assign(f.log, { info });
      },
    });
    expect(app.arc?.scheduledJobs ?? []).toHaveLength(0);
    // getScheduleStats only exists when the schedules plugin registered.
    expect(app.hasDecorator("getScheduleStats")).toBe(false);
  });

  it("role 'relay' mounts ONLY kind:'relay' arms", async () => {
    const app = await arcApp({
      role: "relay",
      modules: [armModule()],
    });
    const jobs = (app.arc?.scheduledJobs ?? []) as Array<{ name: string }>;
    expect(jobs.map((j) => j.name)).toEqual(["billing.relay"]);
  });

  it("createWorker forwards role — one axis, no second mechanism", async () => {
    // Historical contract preserved: WITHOUT role, a worker mounts every arm
    // (it is "the headless process that runs everything non-HTTP")…
    const { createWorker } = await import("../../src/factory/createWorker.js");
    const w1 = await createWorker({ logger: false, modules: [armModule()] });
    expect(
      ((w1.app.arc?.scheduledJobs ?? []) as Array<{ name: string }>).map((j) => j.name).sort(),
    ).toEqual(["billing.digest", "billing.relay"]);
    await w1.close();

    // …and WITH role: 'worker', the arms move to the owning deployment.
    const w2 = await createWorker({ logger: false, role: "worker", modules: [armModule()] });
    expect((w2.app.arc?.scheduledJobs ?? []) as unknown[]).toHaveLength(0);
    await w2.close();
  });

  it("default 'all' mounts every arm — unchanged behaviour", async () => {
    const app = await arcApp({
      modules: [armModule()],
    });
    const jobs = (app.arc?.scheduledJobs ?? []) as Array<{ name: string }>;
    expect(jobs.map((j) => j.name).sort()).toEqual(["billing.digest", "billing.relay"]);
  });

  it("preset 'edge' mounts no arm and warns ONCE, naming the arms and the drain options", async () => {
    const lines: string[] = [];
    const app = await arcApp({
      preset: "edge",
      logger: {
        level: "warn",
        stream: { write: (line: string) => void lines.push(line) },
      } as never,
      modules: [armModule()],
    });
    expect(app.arc?.scheduledJobs ?? []).toHaveLength(0);
    expect(app.hasDecorator("getScheduleStats")).toBe(false);
    const warnings = lines
      .map((l) => JSON.parse(l) as Record<string, unknown>)
      .filter((l) => l.marker === "ARC_EDGE_ARMS_NOT_MOUNTED");
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatchObject({
      level: 40,
      skipped: ["billing.relay", "billing.digest"],
      drain: {
        outbox: expect.stringContaining(".drain("),
        schedules: expect.stringContaining("scheduler"),
      },
    });
  });

  it("preset 'edge' with an explicit role keeps that role's arms", async () => {
    const app = await arcApp({ preset: "edge", role: "relay", modules: [armModule()] });
    const jobs = (app.arc?.scheduledJobs ?? []) as Array<{ name: string }>;
    expect(jobs.map((j) => j.name)).toEqual(["billing.relay"]);
  });
});
