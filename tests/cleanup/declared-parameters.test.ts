/**
 * Declared recipe parameters: a recipe states its schema, the service refuses an undeclared,
 * missing or wrong-typed parameter (400) before `plan()` runs, `introspect()` publishes the schema
 * and the confirmation phrase, and a scheduled system actor can run a recipe unattended.
 */
import type { CleanupStep } from "@classytic/repo-core/cleanup";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type CleanupParameterSchema,
  type CleanupRecipe,
  createCleanupRegistry,
  createCleanupService,
  createDataCleanupModule,
  recipeFromSteps,
  validateCleanupParameters,
} from "../../src/cleanup/index.js";
import { createApp } from "../../src/factory/index.js";
import { allowPublic } from "../../src/permissions/index.js";
import {
  actor,
  draftsRecipe,
  fixedNow,
  manualQueue,
  memEvidenceStore,
  memRunStore,
  must,
  seqId,
} from "./_harness.ts";

const EXPIRY: CleanupParameterSchema = {
  type: "object",
  properties: {
    before: { type: "string", format: "date-time", title: "Older than" },
    organizationId: { type: "string", minLength: 1, maxLength: 64 },
    kinds: { type: "array", items: { type: "string", enum: ["a", "b"] }, uniqueItems: true },
    limit: { type: "integer", minimum: 1, maximum: 1000 },
    dryRun: { type: "boolean" },
  },
  required: ["before"],
  additionalProperties: false,
};

function serviceFor(recipe: CleanupRecipe) {
  const now = fixedNow();
  const runStore = memRunStore(now);
  const evidenceStore = memEvidenceStore();
  const queue = manualQueue();
  const service = createCleanupService({
    registry: createCleanupRegistry([recipe]),
    runStore,
    evidenceStore,
    jobQueue: queue,
    generateId: seqId(),
    now,
  });
  return { service, runStore, evidenceStore, queue };
}

describe("validateCleanupParameters", () => {
  it("accepts a value that satisfies the declaration", () => {
    expect(
      validateCleanupParameters(EXPIRY, {
        before: "2026-01-01T00:00:00Z",
        organizationId: "b1",
        kinds: ["a", "b"],
        limit: 10,
        dryRun: false,
      }),
    ).toEqual([]);
  });

  it("names each refused parameter", () => {
    const issues = validateCleanupParameters(EXPIRY, {
      organizationId: 7,
      kinds: ["a", "a", "c"],
      limit: 1.5,
      dryRun: "yes",
      extra: true,
    });
    expect(issues.map((i) => i.parameter).sort()).toEqual([
      "before",
      "dryRun",
      "extra",
      "kinds",
      "kinds[2]",
      "limit",
      "organizationId",
    ]);
  });

  it("requires an explicit offset on a date-time and a real calendar date", () => {
    expect(validateCleanupParameters(EXPIRY, { before: "2026-01-01T00:00:00" })).toHaveLength(1);
    expect(validateCleanupParameters(EXPIRY, { before: "2026-01-01" })).toHaveLength(1);
    const dated: CleanupParameterSchema = {
      type: "object",
      properties: { on: { type: "string", format: "date" } },
      additionalProperties: false,
    };
    expect(validateCleanupParameters(dated, { on: "2026-02-30" })).toHaveLength(1);
    expect(validateCleanupParameters(dated, { on: "2026-02-28" })).toEqual([]);
  });

  it("never coerces: a numeric string is not an integer", () => {
    expect(
      validateCleanupParameters(EXPIRY, { before: "2026-01-01T00:00:00Z", limit: "5" }),
    ).toEqual([{ parameter: "limit", message: "must be a finite number" }]);
  });
});

describe("registry — the declaration is checked at boot", () => {
  const withParams = (parameters: unknown) =>
    draftsRecipe({ parameters: parameters as CleanupParameterSchema });

  it.each([
    ["an open object", { type: "object", properties: {}, additionalProperties: true }],
    [
      "a keyword the validator would ignore",
      {
        type: "object",
        properties: { code: { type: "string", pattern: "^x" } },
        additionalProperties: false,
      },
    ],
    [
      "required naming an undeclared parameter",
      { type: "object", properties: {}, required: ["ghost"], additionalProperties: false },
    ],
    [
      "a nested array",
      {
        type: "object",
        properties: { ids: { type: "array", items: { type: "array" } } },
        additionalProperties: false,
      },
    ],
    [
      "an object-typed parameter",
      { type: "object", properties: { o: { type: "object" } }, additionalProperties: false },
    ],
  ])("refuses %s", (_name, schema) => {
    expect(() => createCleanupRegistry([withParams(schema)])).toThrow(
      expect.objectContaining({ code: "CLEANUP_INVALID_PARAMETER_SCHEMA" }),
    );
  });

  it("introspect publishes the declaration and the confirmation phrase", () => {
    const [info] = createCleanupRegistry([withParams(EXPIRY)]).introspect();
    expect(info).toMatchObject({ parameters: EXPIRY, confirmationPhrase: "REMOVE DRAFTS" });
  });
});

describe("service — strict parameters", () => {
  it("refuses an undeclared parameter before the recipe plans", async () => {
    const plan = vi.fn(async () => ({ items: [] }));
    const { service } = serviceFor(draftsRecipe({ parameters: EXPIRY, plan }));
    await expect(
      service.preview({
        recipeId: "cleanup.drafts",
        actor,
        parameters: { before: "2026-01-01T00:00:00Z", branchId: "b1" },
      }),
    ).rejects.toMatchObject({
      code: "CLEANUP_INVALID_PARAMETERS",
      statusCode: 400,
      meta: { issues: [{ parameter: "branchId" }] },
    });
    expect(plan).not.toHaveBeenCalled();
  });

  it("a recipe that declares nothing accepts only {}", async () => {
    const { service } = serviceFor(draftsRecipe());
    await expect(service.preview({ recipeId: "cleanup.drafts", actor })).resolves.toBeTruthy();
    await expect(
      service.preview({ recipeId: "cleanup.drafts", actor, parameters: {} }),
    ).resolves.toBeTruthy();
    await expect(
      service.preview({ recipeId: "cleanup.drafts", actor, parameters: { module: "sales" } }),
    ).rejects.toMatchObject({ code: "CLEANUP_INVALID_PARAMETERS" });
  });

  it("execute refuses a bad parameter before persisting a run", async () => {
    const { service, runStore, queue } = serviceFor(draftsRecipe({ parameters: EXPIRY }));
    await expect(
      service.execute({
        recipeId: "cleanup.drafts",
        actor,
        parameters: { before: 20260101 },
        planDigest: "any",
        reason: "r",
        confirmation: "REMOVE DRAFTS",
      }),
    ).rejects.toMatchObject({ code: "CLEANUP_INVALID_PARAMETERS" });
    expect(runStore.runs.size).toBe(0);
    expect(queue.jobs).toEqual([]);
  });
});

describe("recipeFromSteps — declaration reaches introspection and steps", () => {
  it("publishes the schema and phrase, and threads the validated value to the step", async () => {
    let seen: unknown;
    const step: CleanupStep = {
      id: "s.expired",
      resource: "expired holds",
      destructive: true,
      estimate: async (ctx) => {
        seen = ctx.parameters;
        return { resource: "expired holds", estimated: 0 };
      },
      execute: async () => ({ resource: "expired holds", processed: 0, ok: true }),
    };
    const recipe = recipeFromSteps({
      id: "cleanup.disposable",
      label: "Remove disposable data",
      confirmationPhrase: "REMOVE DISPOSABLE",
      parameters: EXPIRY,
      steps: [step],
    });
    const [info] = createCleanupRegistry([recipe]).introspect();
    expect(info).toMatchObject({
      destructive: true,
      parameters: EXPIRY,
      confirmationPhrase: "REMOVE DISPOSABLE",
    });
    const { service } = serviceFor(recipe);
    const plan = await service.preview({
      recipeId: "cleanup.disposable",
      actor,
      parameters: { before: "2026-01-01T00:00:00Z" },
    });
    expect(seen).toEqual({ before: "2026-01-01T00:00:00Z" });
    expect(plan.confirmationPhrase).toBe("REMOVE DISPOSABLE");
  });
});

describe("unattended run by a system actor", () => {
  it("previews, runs with the sealed phrase, and records the system actor in evidence", async () => {
    const nightly = { ref: "system:nightly-disposable", kind: "system" as const };
    const { service, evidenceStore, queue } = serviceFor(draftsRecipe({ parameters: EXPIRY }));
    const parameters = { before: "2026-07-23T00:00:00Z" };
    const plan = await service.preview({ recipeId: "cleanup.drafts", actor: nightly, parameters });
    const run = await service.execute({
      recipeId: "cleanup.drafts",
      actor: nightly,
      parameters,
      planDigest: plan.digest,
      reason: "nightly disposable sweep",
      confirmation: plan.confirmationPhrase,
    });
    await service.processRun(must(queue.jobs[0]).runId);
    const done = await service.getRun(run.id);
    expect(done.status).toBe("completed");
    expect(done.actor).toEqual(nightly);
    expect(done.requestedBy).toBe("system:nightly-disposable");
    expect(must(evidenceStore.evidence[0]).actor).toEqual(nightly);
  });
});

describe("retry keeps the sealed exclusions", () => {
  it("re-arms a failed run that excluded a step", async () => {
    let fail = true;
    const mk = (id: string, run: () => Promise<{ ok: boolean }>): CleanupStep => ({
      id,
      resource: id,
      destructive: true,
      estimate: async () => ({ resource: id, estimated: 1 }),
      execute: async () => ({ resource: id, processed: 1, ...(await run()) }),
    });
    const recipe = recipeFromSteps({
      id: "cleanup.two",
      label: "two",
      steps: [mk("s.a", async () => ({ ok: !fail })), mk("s.b", async () => ({ ok: true }))],
    });
    const { service, queue } = serviceFor(recipe);
    const plan = await service.preview({ recipeId: "cleanup.two", actor, excludeSteps: ["s.b"] });
    const run = await service.execute({
      recipeId: "cleanup.two",
      actor,
      excludeSteps: ["s.b"],
      planDigest: plan.digest,
      reason: "r",
      confirmation: plan.confirmationPhrase,
    });
    await service.processRun(run.id);
    expect((await service.getRun(run.id)).status).toBe("failed");
    fail = false;
    const retried = await service.retry(run.id);
    expect(retried.status).toBe("queued");
    expect(queue.jobs).toHaveLength(2);
  });
});

describe("HTTP — the declared schema is enforced on the wire", () => {
  let app: Awaited<ReturnType<typeof createApp>> | undefined;
  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  async function boot() {
    app = await createApp({
      underPressure: false,
      auth: false,
      logger: false,
      modules: [
        createDataCleanupModule({
          recipes: [draftsRecipe({ parameters: EXPIRY })],
          runStore: memRunStore(),
          evidenceStore: memEvidenceStore(),
          jobQueue: manualQueue(),
          permissions: { view: allowPublic(), execute: allowPublic() },
          resolveActor: () => ({ ref: "system:test", kind: "system" }),
          generateId: seqId(),
          now: fixedNow(),
        }),
      ],
    });
    await app.ready();
    return app;
  }

  const preview = (a: NonNullable<typeof app>, parameters: unknown) =>
    a.inject({
      method: "POST",
      url: "/governance/data-cleanup/preview",
      payload: { recipe: "cleanup.drafts", parameters },
    });

  it("400 for an undeclared parameter, 400 for a wrong type, 200 for a declared one", async () => {
    const a = await boot();
    const undeclared = await preview(a, { before: "2026-01-01T00:00:00Z", branch: "x" });
    expect(undeclared.statusCode).toBe(400);
    expect(JSON.stringify(undeclared.json())).toContain("CLEANUP_INVALID_PARAMETERS");

    const wrongType = await preview(a, { before: 1 });
    expect(wrongType.statusCode).toBe(400);

    const ok = await preview(a, { before: "2026-01-01T00:00:00Z" });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().parameters).toEqual({ before: "2026-01-01T00:00:00Z" });
  });

  it("GET /recipes carries the schema a form renders from", async () => {
    const a = await boot();
    const res = await a.inject({ method: "GET", url: "/governance/data-cleanup/recipes" });
    expect(res.statusCode).toBe(200);
    expect(res.json().recipes[0]).toMatchObject({
      parameters: EXPIRY,
      confirmationPhrase: "REMOVE DRAFTS",
    });
  });
});

describe("verify sees the instant execute ran at", () => {
  it("passes execute's now to verify, however far the clock moved", async () => {
    let t = Date.parse("2026-07-24T00:00:00.000Z");
    const clock = () => {
      t += 60_000;
      return new Date(t);
    };
    const seen: { execute?: number; verify?: number } = {};
    const recipe = draftsRecipe({
      execute: async (_plan, ctx) => {
        seen.execute = ctx.now.getTime();
        return { status: "completed", results: [{ resource: "orders", processed: 0, ok: true }] };
      },
      verify: async (_plan, ctx) => {
        seen.verify = ctx.now.getTime();
        return { ok: true, checks: [] };
      },
    });
    const queue = manualQueue();
    const service = createCleanupService({
      registry: createCleanupRegistry([recipe]),
      runStore: memRunStore(clock),
      evidenceStore: memEvidenceStore(),
      jobQueue: queue,
      generateId: seqId(),
      now: clock,
    });
    const plan = await service.preview({ recipeId: "cleanup.drafts", actor });
    const run = await service.execute({
      recipeId: "cleanup.drafts",
      actor,
      planDigest: plan.digest,
      reason: "r",
      confirmation: plan.confirmationPhrase,
    });
    await service.processRun(run.id);
    expect(seen.execute).toBeDefined();
    expect(seen.verify).toBe(seen.execute);
  });
});
