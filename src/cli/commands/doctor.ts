/**
 * `arc doctor [entry] [--json] [--fix]`: environment checks, static source notes and, given an
 * entry, arc's known pitfalls in the resources it exports. It never boots the app. Every check
 * has a catalogued code; `--json` prints `{ checks }` only; any `fail` sets exit code 1.
 */

import { type Dirent, existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, parse, resolve } from "node:path";
import { loadResourceDefinitions } from "../utils/loadResourcesFromEntry.js";
import { currentAgentRulesBlock, upsertAgentRules } from "./agentsMd.js";
import {
  type DoctorCheck,
  type DoctorStatus,
  doctorCheck,
  resourceDoctorChecks,
} from "./doctorResources.js";

/**
 * Env vars implied by an installed dependency. `names[0]` is the one reported; any of `names`
 * counts as set.
 */
const ENV_BY_DEPENDENCY: ReadonlyArray<{ deps: string[]; names: string[]; detail: string }> = [
  {
    deps: ["better-auth"],
    names: ["BETTER_AUTH_SECRET"],
    detail: "required for Better Auth session encryption",
  },
  {
    deps: ["@classytic/mongokit", "mongoose", "mongodb"],
    names: ["MONGO_URI", "MONGODB_URI", "DATABASE_URL"],
    detail: "required at runtime for MongoDB",
  },
  {
    deps: ["ioredis", "bullmq"],
    names: ["REDIS_URL"],
    detail: "required at runtime for Redis",
  },
];

const ENV_TEMPLATES = [".env.example", ".env.sample", ".env.template"];

/** `label (detail)`, the human line and the JSON `message`. */
function line(label: string, detail?: string): string {
  return detail ? `${label} (${detail})` : label;
}

function envCheck(status: DoctorStatus, label: string, detail?: string): DoctorCheck {
  return doctorCheck({ code: "doctor-env-var", status, message: line(label, detail) });
}

/** `KEY=` names from a dotenv-style file; empty when it is absent. */
function readEnvKeys(file: string): string[] {
  if (!existsSync(file)) return [];
  try {
    return readFileSync(file, "utf-8")
      .split(/\r?\n/)
      .map((l) => /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(l)?.[1])
      .filter((k): k is string => k !== undefined);
  } catch {
    return [];
  }
}

/**
 * Env checks derived from the project, not a fixed list: a var is checked when an installed
 * dependency needs it, or when the project's `.env.example` declares it. A var counts as set
 * when it is in the environment or in `./.env`.
 */
function envChecks(allDeps: Record<string, string>, cwd: string): DoctorCheck[] {
  const configured = new Set(readEnvKeys(resolve(cwd, ".env")));
  const isSet = (name: string) => Boolean(process.env[name]) || configured.has(name);
  const out: DoctorCheck[] = [];
  const covered = new Set<string>();

  for (const rule of ENV_BY_DEPENDENCY) {
    const dep = rule.deps.find((d) => allDeps[d]);
    if (!dep) continue;
    for (const n of rule.names) covered.add(n);
    const found = rule.names.find(isSet);
    if (found) {
      out.push(envCheck("pass", `${found} set`));
    } else {
      const also = rule.names.slice(1);
      out.push(
        envCheck(
          "warn",
          `${rule.names[0]} not set`,
          `${rule.detail} (${dep} installed)${also.length ? `; also accepted: ${also.join(", ")}` : ""}`,
        ),
      );
    }
  }

  const template = ENV_TEMPLATES.find((f) => existsSync(resolve(cwd, f)));
  if (template) {
    for (const name of readEnvKeys(resolve(cwd, template))) {
      if (covered.has(name)) continue;
      covered.add(name);
      if (!isSet(name)) out.push(envCheck("warn", `${name} not set`, `declared in ${template}`));
    }
  }
  return out;
}

const SOURCE_EXTENSIONS = /\.(?:[cm]?[jt]s|tsx|jsx)$/;
const MAX_SCANNED_FILES = 2000;

/** Concatenated source text under `src/` (or the project root), skipping node_modules/dist. */
function readProjectSource(cwd: string): string {
  const root = existsSync(resolve(cwd, "src")) ? resolve(cwd, "src") : cwd;
  const chunks: string[] = [];
  const stack = [root];
  while (stack.length > 0 && chunks.length < MAX_SCANNED_FILES) {
    const dir = stack.pop() as string;
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      if (e.name === "node_modules" || e.name === "dist" || e.name.startsWith(".")) continue;
      const full = join(dir, e.name);
      if (e.isDirectory()) stack.push(full);
      else if (SOURCE_EXTENSIONS.test(e.name)) {
        try {
          chunks.push(readFileSync(full, "utf-8"));
        } catch {
          // unreadable: skip
        }
      }
    }
  }
  return chunks.join("\n");
}

/** Static notes arc cannot decide at boot: proxy trust and empty readiness. */
function sourceNotes(cwd: string): DoctorCheck[] {
  const source = readProjectSource(cwd);
  if (!/createApp|createWorker/.test(source)) return [];
  const notes: DoctorCheck[] = [];
  if (!/\btrustProxy\b|\btrustedProxies\b/.test(source)) {
    notes.push(
      doctorCheck({
        code: "doctor-trust-proxy-unset",
        status: "info",
        message: line(
          "trustProxy not set in source",
          "preset 'production' defaults to false; behind a load balancer or Cloudflare request.ip is then the proxy's address (rate limits, audit). Set trustedProxies (cloudflare, hops, cidrs) or trustProxy explicitly",
        ),
      }),
    );
  }
  if (!/\bhealthChecks\b|\bchecks\s*:/.test(source)) {
    notes.push(
      doctorCheck({
        code: "doctor-readiness-checks-missing",
        status: "info",
        message: line(
          "no readiness checks found in source",
          "/_health/ready can never report not_ready; add module healthChecks or arcPlugins.health.checks",
        ),
      }),
    );
  }
  return notes;
}

function environmentChecks(cwd: string): DoctorCheck[] {
  const results: DoctorCheck[] = [];

  const nodeVersion = process.versions.node;
  const nodeMajor = Number(nodeVersion.split(".")[0] ?? "0");
  results.push(
    doctorCheck({
      code: "doctor-node-version",
      status: nodeMajor >= 22 ? "pass" : "fail",
      message: line(`Node.js ${nodeVersion}`, "required: >=22"),
    }),
  );

  const pkg = findPackageJson(cwd);
  const allDeps = { ...(pkg?.dependencies ?? {}), ...(pkg?.devDependencies ?? {}) };

  const arcVersion = allDeps["@classytic/arc"];
  results.push(
    doctorCheck({
      code: "doctor-arc-dependency",
      status: arcVersion ? "pass" : "warn",
      message: arcVersion
        ? `@classytic/arc ${arcVersion}`
        : "@classytic/arc not found in dependencies",
    }),
  );

  const fastifyVersion = allDeps.fastify;
  if (fastifyVersion) {
    const clean = fastifyVersion.replace(/^[\^~>=<]+/, "").split("-")[0] ?? "0.0.0";
    const ok = Number(clean.split(".")[0] ?? "0") >= 5;
    results.push(
      doctorCheck({
        code: "doctor-fastify-version",
        status: ok ? "pass" : "fail",
        message: line(
          `fastify ${fastifyVersion}`,
          ok ? "required: ^5.0.0" : "required: ^5.0.0, Arc requires Fastify 5",
        ),
      }),
    );
  } else {
    results.push(
      doctorCheck({
        code: "doctor-fastify-version",
        status: "fail",
        message: line("fastify not found in dependencies", "required: ^5.0.0"),
      }),
    );
  }

  results.push(tsconfigCheck(cwd));

  const optionalDeps: Array<{ name: string; purpose: string }> = [
    { name: "@fastify/rate-limit", purpose: "rate limiting" },
    { name: "@fastify/helmet", purpose: "security headers" },
    { name: "@fastify/cors", purpose: "CORS support" },
  ];
  for (const dep of optionalDeps) {
    results.push(
      doctorCheck({
        code: "doctor-optional-dependency",
        status: allDeps[dep.name] ? "pass" : "warn",
        message: allDeps[dep.name]
          ? `${dep.name} installed`
          : line(`${dep.name} not installed`, `${dep.purpose} disabled`),
      }),
    );
  }
  if (allDeps["better-auth"]) {
    results.push(
      doctorCheck({
        code: "doctor-optional-dependency",
        status: "pass",
        message: `better-auth ${allDeps["better-auth"]}`,
      }),
    );
  }

  results.push(...envChecks(allDeps, cwd));
  results.push(...sourceNotes(cwd));
  return results;
}

function tsconfigCheck(cwd: string): DoctorCheck {
  const tsconfigPath = resolve(cwd, "tsconfig.json");
  if (!existsSync(tsconfigPath)) {
    return doctorCheck({
      code: "doctor-tsconfig",
      status: "warn",
      message: "tsconfig.json not found",
    });
  }
  try {
    const stripped = readFileSync(tsconfigPath, "utf-8").replace(/\/\/.*$/gm, "");
    const moduleRes = JSON.parse(stripped)?.compilerOptions?.moduleResolution;
    if (moduleRes && !["nodenext", "node16", "bundler"].includes(String(moduleRes).toLowerCase())) {
      return doctorCheck({
        code: "doctor-tsconfig",
        status: "warn",
        message: line(
          "tsconfig.json found",
          `moduleResolution "${moduleRes}", recommend "NodeNext" or "Bundler"`,
        ),
      });
    }
  } catch {
    // unparsable tsconfig: tsc reports it; doctor only checks moduleResolution
  }
  return doctorCheck({ code: "doctor-tsconfig", status: "pass", message: "tsconfig.json found" });
}

/** Load the entry's resources and run the resource checks; the scan must see at least one. */
async function entryChecks(entryPath: string): Promise<DoctorCheck[]> {
  let resources: Awaited<ReturnType<typeof loadResourceDefinitions>>;
  try {
    resources = await loadResourceDefinitions(entryPath);
  } catch (err) {
    return [
      doctorCheck({
        code: "doctor-entry-load-failed",
        status: "fail",
        message: `${entryPath}: ${err instanceof Error ? err.message : String(err)}`,
      }),
    ];
  }
  const routes = resources.reduce((n, r) => n + (r.routes?.length ?? 0), 0);
  const actions = resources.reduce((n, r) => n + Object.keys(r.actions ?? {}).length, 0);
  const scan = doctorCheck({
    code: "doctor-resource-scan",
    status: resources.length > 0 ? "pass" : "fail",
    message:
      resources.length > 0
        ? `scanned ${resources.length} resource${resources.length === 1 ? "" : "s"}, ${routes} routes, ${actions} actions in ${entryPath}`
        : `no defineResource() results exported by ${entryPath}`,
  });
  return [scan, ...resourceDoctorChecks(resources)];
}

/** The AGENTS.md arc block, when the file exists: current, stale, or rewritten under `--fix`. */
function agentsMdCheck(cwd: string, fix: boolean): DoctorCheck[] {
  const target = resolve(cwd, "AGENTS.md");
  if (!existsSync(target)) return [];
  const existing = readFileSync(target, "utf8");
  const next = upsertAgentRules(existing, currentAgentRulesBlock());
  if (existing === next) {
    return [
      doctorCheck({
        code: "doctor-agents-md-stale",
        status: "pass",
        message: "AGENTS.md arc block is current",
      }),
    ];
  }
  if (fix) {
    writeFileSync(target, next);
    return [
      doctorCheck({
        code: "doctor-agents-md-stale",
        status: "pass",
        message: "AGENTS.md arc block rewritten for the installed arc",
      }),
    ];
  }
  return [
    doctorCheck({
      code: "doctor-agents-md-stale",
      status: "warn",
      message: "AGENTS.md arc block is stale or missing",
    }),
  ];
}

const TAG: Record<DoctorStatus, string> = {
  pass: "[pass]",
  warn: "[warn]",
  info: "[info]",
  fail: "[FAIL]",
};

function printHuman(checks: readonly DoctorCheck[]): void {
  console.log("\nArc Doctor\n");
  const count: Record<DoctorStatus, number> = { pass: 0, warn: 0, fail: 0, info: 0 };
  for (const c of checks) {
    const where = [c.resource && `resource '${c.resource}'`, c.route].filter(Boolean).join(" ");
    console.log(`  ${TAG[c.status]} ${where ? `${where}: ` : ""}${c.message}`);
    if (c.resource && c.status !== "pass" && c.fix) console.log(`         fix: ${c.fix}`);
    count[c.status]++;
  }
  console.log(`\n${count.pass} passed, ${count.warn} warnings, ${count.fail} failures\n`);
}

export async function doctor(args: string[] = []): Promise<void> {
  const json = args.includes("--json");
  const fix = args.includes("--fix");
  const entryPath = args.find((a) => !a.startsWith("--"));
  const cwd = process.cwd();

  const checks: DoctorCheck[] = [
    ...environmentChecks(cwd),
    ...(entryPath ? await entryChecks(entryPath) : []),
    ...agentsMdCheck(cwd, fix),
  ];

  if (json) console.log(JSON.stringify({ checks }, null, 2));
  else printHuman(checks);

  if (checks.some((c) => c.status === "fail")) process.exitCode = 1;
}

function findPackageJson(dir: string): Record<string, Record<string, string>> | null {
  let current = resolve(dir);
  const root = parse(current).root;
  while (current !== root) {
    const p = join(current, "package.json");
    try {
      if (existsSync(p)) return JSON.parse(readFileSync(p, "utf-8"));
    } catch {
      // unreadable package.json: keep walking
    }
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return null;
}
