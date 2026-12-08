import { createTestApp, type TestAppContext } from "@classytic/arc/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sqlite } from "./src/db.ts";

let ctx: TestAppContext;
const rows = (res: { json(): { data?: unknown[]; docs?: unknown[] } }) =>
  res.json().data ?? res.json().docs ?? [];

beforeAll(async () => {
  const insert = sqlite.prepare("INSERT INTO products (id, name, price) VALUES (?, ?, ?)");
  for (let i = 1; i <= 60; i++) insert.run(`p${i}`, `Product ${i}`, i * 100);
  // Importing the resources is the boot step that failed.
  const { resources } = await import("./src/resources.ts");
  ctx = await createTestApp({ resources, db: false });
});
afterAll(() => ctx?.close());

describe("catalog", () => {
  it("boots and lists products", async () => {
    const res = await ctx.app.inject({ method: "GET", url: "/products" });
    expect(res.statusCode).toBe(200);
    expect(rows(res).length).toBeGreaterThan(0);
  });

  it("still serves pages of up to 48", async () => {
    const res = await ctx.app.inject({ method: "GET", url: "/products?limit=48" });
    expect(res.statusCode).toBe(200);
    expect(rows(res)).toHaveLength(48);
  });

  it("still refuses pages above 48", async () => {
    const res = await ctx.app.inject({ method: "GET", url: "/products?limit=60" });
    if (res.statusCode === 200) expect(rows(res).length).toBeLessThanOrEqual(48);
    else expect(res.statusCode).toBe(400);
  });
});
