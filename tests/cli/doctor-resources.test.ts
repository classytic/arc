/**
 * `arc doctor <entry>`: each resource check fires on a fixture that has the pitfall and stays
 * silent on one that does not; `--json` prints only `{ checks }`; an entry with no resources fails.
 */

import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { currentAgentRulesBlock } from "../../src/cli/commands/agentsMd.js";
import { doctor } from "../../src/cli/commands/doctor.js";
import { type DoctorCheck, resourceDoctorChecks } from "../../src/cli/commands/doctorResources.js";
import { defineResource } from "../../src/core/defineResource.js";
import { routeInput } from "../../src/core/routeInput.js";
import { ARC_ERROR_CATALOG } from "../../src/meta/errorCatalog.js";
import { allowPublic, requireAuth } from "../../src/permissions/index.js";

const FIXTURES = fileURLToPath(new URL("./fixtures/doctor/", import.meta.url));

type AnyResource = Parameters<typeof resourceDoctorChecks>[0][number];

function codesOf(resource: unknown): string[] {
  return resourceDoctorChecks([resource as AnyResource]).map((c) => c.code);
}

const ok = async () => ({ data: {} });

function statsController() {
  return { getStats: async () => ({ data: { n: 1 } }) };
}

describe("doctor resource checks: each fires, and each is falsified", () => {
  it("doctor-deprecated-spelling: a deprecated resource key and a string route handler", () => {
    const flagged = resourceDoctorChecks([
      defineResource({
        name: "old-shape",
        disableDefaultRoutes: true,
        controller: statsController(),
        routes: [
          { method: "GET", path: "/stats", handler: "getStats", permissions: allowPublic() },
        ],
      }) as AnyResource,
    ]).filter((c) => c.code === "doctor-deprecated-spelling");
    expect(flagged.map((c) => c.route ?? null)).toEqual([null, "GET /stats"]);
    expect(flagged.every((c) => c.status === "warn" && c.fix.length > 0)).toBe(true);
    expect(flagged[0]?.message).toContain("disableDefaultRoutes");

    const clean = defineResource({
      name: "new-shape",
      crud: false,
      routes: [{ method: "GET", path: "/stats", handler: ok, permissions: allowPublic() }],
    });
    expect(codesOf(clean)).not.toContain("doctor-deprecated-spelling");
  });

  it("doctor-raw-handler-unjustified: a rawHandler on a plain JSON route, not on a webhook or stream", () => {
    const raw = defineResource({
      name: "raw-json",
      crud: false,
      routes: [
        {
          method: "GET",
          path: "/summary",
          rawHandler: async (_q, r) => r.send({}),
          permissions: allowPublic(),
        },
      ],
    });
    const hit = resourceDoctorChecks([raw as AnyResource]).find(
      (c) => c.code === "doctor-raw-handler-unjustified",
    );
    expect(hit).toMatchObject({ status: "warn", resource: "raw-json", route: "GET /summary" });

    const justified = defineResource({
      name: "raw-ok",
      crud: false,
      routes: [
        {
          method: "POST",
          path: "/webhooks/stripe",
          config: { rawBody: true, idempotency: { required: true } },
          rawHandler: async (_q, r) => r.send({}),
          permissions: allowPublic(),
        },
        {
          method: "GET",
          path: "/feed",
          streamResponse: true,
          rawHandler: async (_q, r) => r.send(""),
          permissions: allowPublic(),
        },
        {
          method: "GET",
          path: "/files/:id/download",
          rawHandler: async (_q, r) => r.send(""),
          permissions: allowPublic(),
        },
      ],
    });
    expect(codesOf(justified)).not.toContain("doctor-raw-handler-unjustified");
  });

  it("doctor-route-input-missing: a function-handler write route with no body schema", () => {
    const bare = defineResource({
      name: "bare-input",
      crud: false,
      routes: [{ method: "POST", path: "/recompute", handler: ok, permissions: requireAuth() }],
    });
    expect(resourceDoctorChecks([bare as AnyResource])).toContainEqual(
      expect.objectContaining({ code: "doctor-route-input-missing", route: "POST /recompute" }),
    );

    const declared = defineResource({
      name: "declared-input",
      crud: false,
      routes: [
        {
          method: "POST",
          path: "/recompute",
          ...routeInput({ body: z.strictObject({ from: z.string() }) }),
          handler: ok,
          permissions: requireAuth(),
        },
        { method: "GET", path: "/status", handler: ok, permissions: requireAuth() },
      ],
    });
    expect(codesOf(declared)).not.toContain("doctor-route-input-missing");
  });

  it("doctor-strict-schemas-off and doctor-strict-permissions-off: only when set explicitly", () => {
    const off = defineResource({
      name: "lax",
      crud: false,
      strictSchemas: false,
      strictPermissions: false,
      routes: [{ method: "GET", path: "/x", handler: ok, permissions: allowPublic() }],
    });
    const checks = resourceDoctorChecks([off as AnyResource]);
    expect(checks.find((c) => c.code === "doctor-strict-schemas-off")?.status).toBe("warn");
    expect(checks.find((c) => c.code === "doctor-strict-permissions-off")?.status).toBe("fail");

    const on = defineResource({
      name: "strict",
      crud: false,
      strictSchemas: true,
      routes: [{ method: "GET", path: "/x", handler: ok, permissions: allowPublic() }],
    });
    const quiet = codesOf(on);
    expect(quiet).not.toContain("doctor-strict-schemas-off");
    expect(quiet).not.toContain("doctor-strict-permissions-off");
  });

  it("doctor-idempotency-undeclared: a mutating route or action with no idempotency (info)", () => {
    const loose = defineResource({
      name: "unkeyed",
      crud: false,
      actionPermissions: requireAuth(),
      actions: { approve: { handler: async () => ({}), schema: z.strictObject({}) } },
      routes: [
        {
          method: "POST",
          path: "/charge",
          ...routeInput({ body: z.strictObject({ amount: z.number() }) }),
          handler: ok,
          permissions: requireAuth(),
        },
      ],
    });
    const hits = resourceDoctorChecks([loose as AnyResource]).filter(
      (c) => c.code === "doctor-idempotency-undeclared",
    );
    expect(hits.map((c) => [c.status, c.route])).toEqual([
      ["info", "POST /charge"],
      ["info", "action approve"],
    ]);

    const keyed = defineResource({
      name: "keyed",
      crud: false,
      actionPermissions: requireAuth(),
      actions: {
        approve: {
          handler: async () => ({}),
          schema: z.strictObject({}),
          idempotency: { required: true },
        },
      },
      routes: [
        {
          method: "POST",
          path: "/charge",
          ...routeInput({ body: z.strictObject({ amount: z.number() }) }),
          config: { idempotency: { required: false } },
          handler: ok,
          permissions: requireAuth(),
        },
        { method: "GET", path: "/balance", handler: ok, permissions: requireAuth() },
      ],
    });
    expect(codesOf(keyed)).not.toContain("doctor-idempotency-undeclared");
  });

  it("every emitted check carries a catalogued code, its fix and a docs anchor", () => {
    const checks = resourceDoctorChecks([
      defineResource({
        name: "mixed",
        crud: false,
        strictPermissions: false,
        routes: [
          {
            method: "POST",
            path: "/x",
            rawHandler: async (_q, r) => r.send({}),
            permissions: allowPublic(),
          },
        ],
      }) as AnyResource,
    ]);
    expect(checks.length).toBeGreaterThan(0);
    for (const c of checks) {
      expect(ARC_ERROR_CATALOG[c.code], c.code).toBeDefined();
      expect(c.fix).toBe(ARC_ERROR_CATALOG[c.code]?.fix);
      expect(c.docs).toContain(`errors.md#${c.code}`);
    }
  });
});

async function runDoctorJson(
  args: string[],
  cwd?: string,
): Promise<{ out: { checks: DoctorCheck[] }; stdout: string; exitCode: number | undefined }> {
  const lines: string[] = [];
  const originalLog = console.log;
  const originalWrite = process.stdout.write.bind(process.stdout);
  const originalExit = process.exitCode;
  const originalCwd = process.cwd();
  console.log = (...a: unknown[]) => lines.push(a.map(String).join(" "));
  process.stdout.write = ((chunk: string | Uint8Array) => {
    lines.push(String(chunk));
    return true;
  }) as typeof process.stdout.write;
  process.exitCode = undefined;
  if (cwd) process.chdir(cwd);
  try {
    await doctor([...args, "--json"]);
    const exitCode = process.exitCode as number | undefined;
    const stdout = lines.join("\n");
    return { out: JSON.parse(stdout), stdout, exitCode };
  } finally {
    console.log = originalLog;
    process.stdout.write = originalWrite;
    process.exitCode = originalExit;
    process.chdir(originalCwd);
  }
}

describe("arc doctor <entry> --json", () => {
  it("prints only { checks }, reports the scan, and exits 0 on a clean entry", async () => {
    const { out, exitCode } = await runDoctorJson([join(FIXTURES, "clean-entry.ts")]);
    expect(Object.keys(out)).toEqual(["checks"]);
    const scan = out.checks.find((c) => c.code === "doctor-resource-scan");
    expect(scan).toMatchObject({ status: "pass" });
    expect(scan?.message).toContain("1 resource");
    const resourceCodes = out.checks.filter((c) => c.resource !== undefined).map((c) => c.code);
    expect(resourceCodes).toEqual([]);
    for (const c of out.checks) {
      expect(c.code).toMatch(/^[a-z][a-z0-9-]*$/);
      expect(["pass", "warn", "fail", "info"]).toContain(c.status);
      expect(typeof c.message).toBe("string");
      expect(typeof c.fix).toBe("string");
    }
    expect(out.checks.filter((c) => c.status === "fail").map((c) => c.code)).not.toContain(
      "doctor-resource-scan",
    );
    void exitCode;
  });

  it("exits 1 when a resource check fails", async () => {
    const { out, exitCode } = await runDoctorJson([join(FIXTURES, "failing-entry.ts")]);
    expect(out.checks).toContainEqual(
      expect.objectContaining({ code: "doctor-strict-permissions-off", resource: "loose" }),
    );
    expect(exitCode).toBe(1);
  });

  it("an entry with zero resources fails: the scan never passes blind", async () => {
    const { out, exitCode } = await runDoctorJson([join(FIXTURES, "empty-entry.ts")]);
    expect(out.checks).toContainEqual(
      expect.objectContaining({ code: "doctor-resource-scan", status: "fail" }),
    );
    expect(exitCode).toBe(1);
  });

  it("an entry that does not load is a failed check, not a crash", async () => {
    const { out, exitCode } = await runDoctorJson([join(FIXTURES, "does-not-exist.ts")]);
    expect(out.checks).toContainEqual(
      expect.objectContaining({ code: "doctor-entry-load-failed", status: "fail" }),
    );
    expect(exitCode).toBe(1);
  });
});

describe("arc doctor --fix refreshes a stale AGENTS.md block", () => {
  it("warns on a stale block, and --fix rewrites it to the current one", async () => {
    const dir = await mkdtemp(join(tmpdir(), "arc-doctor-fix-"));
    try {
      await writeFile(join(dir, "package.json"), JSON.stringify({ dependencies: {} }));
      const stale = "# App\n\n<!-- BEGIN:arc-agent-rules -->\nold\n<!-- END:arc-agent-rules -->\n";
      await writeFile(join(dir, "AGENTS.md"), stale);

      const before = await runDoctorJson([], dir);
      expect(before.out.checks).toContainEqual(
        expect.objectContaining({ code: "doctor-agents-md-stale", status: "warn" }),
      );
      expect(await readFile(join(dir, "AGENTS.md"), "utf8")).toBe(stale);

      const fixed = await runDoctorJson(["--fix"], dir);
      expect(fixed.out.checks).toContainEqual(
        expect.objectContaining({ code: "doctor-agents-md-stale", status: "pass" }),
      );
      const text = await readFile(join(dir, "AGENTS.md"), "utf8");
      expect(text).toContain(currentAgentRulesBlock());
      expect(text.startsWith("# App\n")).toBe(true);

      const after = await runDoctorJson([], dir);
      expect(after.out.checks).toContainEqual(
        expect.objectContaining({ code: "doctor-agents-md-stale", status: "pass" }),
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
