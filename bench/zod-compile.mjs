/**
 * `z.compile` against the standard parser on the schema shapes arc parses per request
 * (`routeInput` body / querystring, an action body). Run: `node bench/zod-compile.mjs [ms-per-case]`.
 */

import { performance } from "node:perf_hooks";
import { z } from "zod";

const budgetMs = Number.parseInt(process.argv[2] ?? "400", 10);

const shapes = {
  "body, 10 keys": {
    schema: z.object({
      name: z.string().min(1).max(200),
      sku: z.string().regex(/^[A-Z0-9-]+$/),
      price: z.number().nonnegative(),
      quantity: z.number().int().min(0),
      status: z.enum(["draft", "active", "archived"]),
      tags: z.array(z.string()).max(20),
      description: z.string().optional(),
      featured: z.boolean().default(false),
      weightKg: z.number().positive().optional(),
      supplier: z.object({ id: z.string(), name: z.string() }).optional(),
    }),
    value: {
      name: "Glazed floor tile",
      sku: "TILE-60X60-GLZ",
      price: 1250,
      quantity: 40,
      status: "active",
      tags: ["floor", "glazed", "60x60"],
      featured: true,
      weightKg: 28.5,
      supplier: { id: "s1", name: "Supplier One" },
    },
  },
  "querystring, 6 keys": {
    schema: z.strictObject({
      page: z.number().int().min(1).optional(),
      limit: z.number().int().min(1).max(100).optional(),
      sort: z.string().optional(),
      status: z.enum(["draft", "active", "archived"]).optional(),
      from: z.iso.date().optional(),
      to: z.iso.date().optional(),
    }),
    value: { page: 2, limit: 20, sort: "-createdAt", status: "active", from: "2026-11-01" },
  },
  "action body, 4 keys": {
    schema: z.strictObject({
      reason: z.string().min(3),
      amount: z.number().positive(),
      method: z.enum(["cash", "card", "bank"]),
      note: z.string().max(500).optional(),
    }),
    value: { reason: "damaged in transit", amount: 500, method: "cash" },
  },
};

/** Operations per second of `fn`, after a warm-up, over `budgetMs`. */
function opsPerSec(fn) {
  for (let i = 0; i < 20_000; i++) fn();
  let n = 0;
  const start = performance.now();
  let now = start;
  while (now - start < budgetMs) {
    for (let i = 0; i < 1000; i++) fn();
    n += 1000;
    now = performance.now();
  }
  return (n / (now - start)) * 1000;
}

const rows = [];
for (const [name, { schema, value }] of Object.entries(shapes)) {
  const compiled = z.compile(schema, { strict: true });
  const std = opsPerSec(() => schema.safeParse(value));
  const aot = opsPerSec(() => compiled.safeParse(value));
  const bad = { ...value, [Object.keys(value)[0]]: 42 };
  const stdBad = opsPerSec(() => schema.safeParse(bad));
  const aotBad = opsPerSec(() => compiled.safeParse(bad));
  rows.push({
    schema: name,
    "valid ns (std)": Math.round(1e9 / std),
    "valid ns (compiled)": Math.round(1e9 / aot),
    "valid speedup": `${(aot / std).toFixed(2)}x`,
    "invalid ns (std)": Math.round(1e9 / stdBad),
    "invalid ns (compiled)": Math.round(1e9 / aotBad),
  });
}

const compileCost = performance.now();
for (let i = 0; i < 100; i++) z.compile(shapes["body, 10 keys"].schema, { strict: true });
const perCompileMs = (performance.now() - compileCost) / 100;

console.log(`node ${process.version}, zod ${z.core?.version?.major ?? 4}.x, ${budgetMs} ms per case`);
console.table(rows);
console.log(`z.compile of the 10-key body schema: ${perCompileMs.toFixed(3)} ms per call`);
