/**
 * A run keeps its lease through a step that reports no progress for longer than it, so a recovery sweep never hands
 * an executing run to a second worker; a run whose worker died stays claimable.
 */
import { describe, expect, it } from "vitest";
import { createCleanupRegistry, createCleanupService } from "../../src/cleanup/index.js";
import {
  actor,
  draftsRecipe,
  manualQueue,
  memEvidenceStore,
  memRunStore,
  must,
} from "./_harness.js";

const LEASE_MS = 90;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function setup(execute: () => Promise<void>) {
  const runStore = memRunStore();
  const service = createCleanupService({
    registry: createCleanupRegistry([
      draftsRecipe({
        execute: async () => {
          await execute();
          return { status: "completed", results: [{ resource: "orders", processed: 3, ok: true }] };
        },
      }),
    ]),
    runStore,
    evidenceStore: memEvidenceStore(),
    jobQueue: manualQueue(),
    leaseMs: LEASE_MS,
  });
  const start = async () => {
    const plan = await service.preview({ recipeId: "cleanup.drafts", actor });
    return service.execute({
      recipeId: "cleanup.drafts",
      planDigest: plan.digest,
      reason: "test",
      confirmation: "REMOVE DRAFTS",
      actor,
    });
  };
  return { runStore, service, start };
}

describe("cleanup lease heartbeat", () => {
  it("a silent step longer than the lease is executed once", async () => {
    let executions = 0;
    const { runStore, service, start } = setup(async () => {
      executions += 1;
      await sleep(LEASE_MS * 4);
    });
    const run = await start();
    const owner = service.processRun(run.id);
    await sleep(LEASE_MS * 2);
    await service.processRun(run.id);
    await owner;
    expect(executions).toBe(1);
    expect(must(await runStore.get(run.id)).status).toBe("completed");
  });

  it("a run whose lease lapsed is claimed and finished by the next worker", async () => {
    let executions = 0;
    const { runStore, service, start } = setup(async () => {
      executions += 1;
    });
    const run = await start();
    // The dead worker: claimed and marked running, then nothing.
    const lease = { token: "dead", expiresAt: new Date(Date.now() + LEASE_MS) };
    await runStore.claim(run.id, lease);
    await runStore.compareAndTransition(run.id, ["queued"], "running", {}, lease.token);
    await service.processRun(run.id);
    expect(executions).toBe(0);
    await sleep(LEASE_MS + 20);
    await service.processRun(run.id);
    expect(executions).toBe(1);
    expect(must(await runStore.get(run.id)).status).toBe("completed");
  });
});
