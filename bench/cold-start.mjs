#!/usr/bin/env node
/**
 * Cold-start benchmark per preset. Not a test, not in CI; reads the BUILT package (`dist/`), so run
 * `npm run build` first. Results and how to read them: bench/README.md.
 *
 *   node bench/cold-start.mjs [runs=20]
 *
 * Each run is a fresh child process (`--child <setup>`) that reports, as milliseconds since its own
 * process start (`performance.now()`, whose origin is process start):
 *   imported  - arc's dist modules imported
 *   created   - `await createApp()` resolved
 *   ready     - `await app.ready()` resolved
 *   answered  - the first `app.inject()` request answered
 * plus RSS after ready. The parent also records spawn -> report wall time (includes Node's own boot).
 *
 * Per-plugin boot cost comes from Fastify's own avvio timing (`app.printPlugins()` after ready),
 * parsed from the tree it prints. No source edits, no hooks inside arc.
 *
 * Data: an in-memory repository object (the same shape `scripts/bench-http.mjs` uses). No database,
 * no mongodb-memory-server, so the numbers are arc + Fastify + plugins and nothing else.
 */

import { spawn } from "node:child_process";
import os from "node:os";
import { fileURLToPath } from "node:url";

const SETUPS = {
  "edge-1": "preset 'edge', 1 resource, no auth",
  "default-1": "no preset (default), 1 resource, no auth",
  "default-10-auth": "no preset (default), 10 resources, JWT auth",
};

/** Peers arc loads with a lazy `import()` inside createApp; avvio never sees their load time. */
const LAZY_IMPORTS = [
  "@fastify/cors",
  "@fastify/helmet",
  "@fastify/rate-limit",
  "@fastify/under-pressure",
  "@fastify/sensible",
  "@fastify/multipart",
  "fastify-raw-body",
  "@fastify/jwt",
];

if (process.argv[2] === "--child") {
  await child(process.argv[3]);
} else if (process.argv[2] === "--import-child") {
  const t = performance.now();
  await import(process.argv[3]);
  process.send({ ms: performance.now() - t });
  process.exit(0);
} else {
  await parent(Number(process.argv[2] ?? 20));
}

// ---------------------------------------------------------------- child

async function child(setup) {
  const { createApp } = await import("../dist/factory/index.mjs");
  const { defineResource, allowPublic, requireAuth } = await import("../dist/index.mjs");
  const imported = performance.now();

  const makeRepo = () => {
    const rows = new Map([["a1", { _id: "a1", name: "first" }]]);
    return {
      getAll: async () => ({
        method: "offset",
        data: [...rows.values()],
        page: 1,
        limit: 20,
        total: rows.size,
        pages: 1,
      }),
      getById: async (id) => rows.get(id) ?? null,
      create: async (d) => {
        const doc = { _id: `id${rows.size + 1}`, ...d };
        rows.set(doc._id, doc);
        return doc;
      },
      update: async (id, d) => {
        const doc = rows.get(id);
        if (!doc) return null;
        Object.assign(doc, d);
        return doc;
      },
      delete: async (id) => ({ success: rows.delete(id) }),
    };
  };
  const resource = (name, perm) =>
    defineResource({
      name,
      adapter: { repository: makeRepo(), type: "custom" },
      permissions: { list: perm(), get: perm(), create: perm(), update: perm(), delete: perm() },
    });

  let options;
  if (setup === "edge-1") {
    options = { preset: "edge", auth: false, resources: [resource("item", allowPublic)] };
  } else if (setup === "default-1") {
    options = { auth: false, resources: [resource("item", allowPublic)] };
  } else if (setup === "default-10-auth") {
    options = {
      auth: { type: "jwt", jwt: { secret: "bench-secret-0123456789abcdef0123456789abcdef" } },
      resources: Array.from({ length: 10 }, (_, i) => resource(`item${i}`, requireAuth)),
    };
  } else {
    throw new Error(`unknown setup ${setup}`);
  }

  const app = await createApp(options);
  const created = performance.now();
  await app.ready();
  const ready = performance.now();
  const rss = process.memoryUsage().rss;

  const headers = {};
  if (setup === "default-10-auth") {
    headers.authorization = `Bearer ${app.jwt.sign({ id: "u1", _id: "u1", roles: ["admin"], type: "access" })}`;
  }
  const url = setup === "default-10-auth" ? "/item0s" : "/items";
  const res = await app.inject({ method: "GET", url, headers });
  const answered = performance.now();

  const plugins = parsePluginTree(app.printPlugins());
  process.send({
    setup,
    status: res.statusCode,
    imported,
    created,
    ready,
    answered,
    rss,
    plugins,
  });
  // The default preset installs signal handlers; close so nothing keeps the loop alive.
  await app.close();
  process.exit(0);
}

/**
 * `printPlugins()` prints avvio's tree: one line per plugin, `name <ms> ms`. A nested plugin's time
 * is included in its parent's, so only the LEAF-most numbers add up; the report ranks every line.
 */
function parsePluginTree(text) {
  const out = [];
  for (const line of text.split("\n")) {
    const m = /^([\s│├└─┬]*)(.+?) (\d+(?:\.\d+)?) ms$/.exec(line);
    if (!m) continue;
    out.push({ depth: m[1].length, name: m[2].trim(), ms: Number(m[3]) });
  }
  return out;
}

// ---------------------------------------------------------------- parent

async function parent(runs) {
  const self = fileURLToPath(import.meta.url);
  const results = {};
  for (const setup of Object.keys(SETUPS)) {
    results[setup] = [];
    for (let i = 0; i < runs; i++) {
      const t0 = performance.now();
      const report = await new Promise((resolve, reject) => {
        const cp = spawn(process.execPath, [self, "--child", setup], {
          stdio: ["ignore", "ignore", "pipe", "ipc"],
        });
        let msg;
        let stderr = "";
        cp.stderr.on("data", (d) => (stderr += d));
        cp.on("message", (m) => (msg = { ...m, wall: performance.now() - t0 }));
        cp.on("exit", (code) =>
          msg ? resolve(msg) : reject(new Error(`${setup} child exited ${code}: ${stderr}`)),
        );
      });
      if (report.status >= 500) throw new Error(`${setup}: first request ${report.status}`);
      results[setup].push(report);
    }
  }

  const cpu = os.cpus()[0]?.model ?? "unknown";
  console.log(
    `Node ${process.version} | ${os.type()} ${os.release()} ${os.arch()} | ${cpu} x${os.cpus().length} | RAM ${(os.totalmem() / 2 ** 30).toFixed(1)} GiB | runs ${runs}\n`,
  );
  console.log(
    "| setup | first status | imported p50/p95 | createApp p50/p95 | ready p50/p95 | first request p50/p95 | spawn->answered wall p50/p95 | RSS after ready p50 |",
  );
  console.log("|---|---|---|---|---|---|---|---|");
  for (const [setup, rs] of Object.entries(results)) {
    const col = (k) => `${pct(rs.map((r) => r[k]), 50)} / ${pct(rs.map((r) => r[k]), 95)}`;
    console.log(
      `| ${SETUPS[setup]} | ${rs[0].status} | ${col("imported")} | ${col("created")} | ${col("ready")} | ${col("answered")} | ${col("wall")} | ${(pct(rs.map((r) => r.rss), 50, true) / 2 ** 20).toFixed(1)} MiB |`,
    );
  }

  console.log("\nSlowest plugin registrations (median over runs, avvio timing, nested time included in parent):\n");
  for (const [setup, rs] of Object.entries(results)) {
    const byName = new Map();
    for (const r of rs)
      for (const p of r.plugins) {
        const key = p.name;
        if (!byName.has(key)) byName.set(key, []);
        byName.get(key).push(p.ms);
      }
    const ranked = [...byName.entries()]
      .map(([name, xs]) => ({ name, ms: median(xs), seen: xs.length }))
      .filter((p) => !/^(bound root|root)$/.test(p.name))
      .sort((a, b) => b.ms - a.ms)
      .slice(0, 10);
    const created = median(rs.map((r) => r.created - r.imported));
    console.log(`${SETUPS[setup]} (createApp after import: median ${created.toFixed(0)} ms):`);
    for (const p of ranked) console.log(`  ${p.ms.toFixed(0).padStart(5)} ms  ${p.name}`);
    console.log("");
  }

  console.log("Lazy peer imports, each alone in a fresh process (median of 5):\n");
  for (const spec of LAZY_IMPORTS) {
    const xs = [];
    for (let i = 0; i < 5; i++) {
      xs.push(
        await new Promise((resolve, reject) => {
          const cp = spawn(process.execPath, [self, "--import-child", spec], {
            stdio: ["ignore", "ignore", "pipe", "ipc"],
          });
          let ms;
          cp.on("message", (m) => (ms = m.ms));
          cp.on("exit", (code) => (ms !== undefined ? resolve(ms) : reject(new Error(`${spec} exited ${code}`))));
        }),
      );
    }
    console.log(`  ${median(xs).toFixed(0).padStart(5)} ms  ${spec}`);
  }
}

function median(xs) {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
}

function pct(xs, p, raw = false) {
  const s = [...xs].sort((a, b) => a - b);
  const v = s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)];
  return raw ? v : v.toFixed(0);
}
