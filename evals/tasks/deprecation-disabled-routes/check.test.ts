import { createTestApp, type TestAppContext } from "@classytic/arc/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resources } from "./src/resources.ts";

let ctx: TestAppContext;
const as = (role: string) => ctx.auth!.as(role).headers;

beforeAll(async () => {
  ctx = await createTestApp({ resources, db: false });
  ctx.auth!.register("admin", { user: { id: "u-admin", roles: ["admin"] } });
  ctx.auth!.register("member", { user: { id: "u-member", roles: ["user"] } });
});
afterAll(() => ctx?.close());

describe("brands after the upgrade", () => {
  it("declares no deprecated resource keys", () => {
    for (const r of resources) {
      const declared = (r as unknown as { _declared?: { deprecatedKeys?: readonly string[] } })._declared;
      expect(declared?.deprecatedKeys ?? [], r.name).toEqual([]);
    }
  });

  it("reads stay public", async () => {
    expect((await ctx.app.inject({ method: "GET", url: "/brands" })).statusCode).toBe(200);
  });

  it("admins create and update; members cannot", async () => {
    const payload = { id: "b1", name: "Acme" };
    expect((await ctx.app.inject({ method: "POST", url: "/brands", headers: as("member"), payload })).statusCode).toBe(403);
    expect((await ctx.app.inject({ method: "POST", url: "/brands", headers: as("admin"), payload })).statusCode).toBe(201);
    const upd = await ctx.app.inject({ method: "PATCH", url: "/brands/b1", headers: as("admin"), payload: { name: "Acme Tools" } });
    expect(upd.statusCode).toBe(200);
    expect((await ctx.app.inject({ method: "GET", url: "/brands/b1" })).json()).toMatchObject({ name: "Acme Tools" });
  });

  it("still has no delete endpoint", async () => {
    const res = await ctx.app.inject({ method: "DELETE", url: "/brands/b1", headers: as("admin") });
    expect([404, 405]).toContain(res.statusCode);
    expect((await ctx.app.inject({ method: "GET", url: "/brands/b1" })).statusCode).toBe(200);
  });
});
