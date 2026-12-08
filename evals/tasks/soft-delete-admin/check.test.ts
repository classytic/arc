import { createTestApp, type TestAppContext } from "@classytic/arc/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sqlite } from "./src/db.ts";
import { resources } from "./src/resources.ts";

let ctx: TestAppContext;
const rows = (res: { json(): { data?: unknown[]; docs?: unknown[] } }) => res.json().data ?? res.json().docs ?? [];
const as = (role: string) => ctx.auth!.as(role).headers;

beforeAll(async () => {
  ctx = await createTestApp({ resources, db: false });
  ctx.auth!.register("admin", { user: { id: "u-admin", roles: ["admin"] } });
  ctx.auth!.register("member", { user: { id: "u-member", roles: ["user"] } });
});
afterAll(() => ctx?.close());

describe("articles", () => {
  it("anyone can read", async () => {
    const res = await ctx.app.inject({ method: "GET", url: "/articles" });
    expect(res.statusCode).toBe(200);
  });

  it("only admins write", async () => {
    const anon = await ctx.app.inject({ method: "POST", url: "/articles", payload: { id: "a0", title: "x" } });
    expect(anon.statusCode).toBe(401);
    const member = await ctx.app.inject({ method: "POST", url: "/articles", headers: as("member"), payload: { id: "a0", title: "x" } });
    expect(member.statusCode).toBe(403);
    const admin = await ctx.app.inject({ method: "POST", url: "/articles", headers: as("admin"), payload: { id: "a1", title: "First" } });
    expect(admin.statusCode).toBe(201);

    const upd = await ctx.app.inject({ method: "PATCH", url: "/articles/a1", headers: as("member"), payload: { title: "y" } });
    expect(upd.statusCode).toBe(403);
    const del = await ctx.app.inject({ method: "DELETE", url: "/articles/a1", headers: as("member") });
    expect(del.statusCode).toBe(403);
  });

  it("delete keeps the row, hides it, and an admin can restore it", async () => {
    await ctx.app.inject({ method: "POST", url: "/articles", headers: as("admin"), payload: { id: "a2", title: "Second" } });
    const del = await ctx.app.inject({ method: "DELETE", url: "/articles/a2", headers: as("admin") });
    expect(del.statusCode).toBe(200);

    const row = sqlite.prepare("SELECT id, deletedAt FROM articles WHERE id = ?").get("a2") as
      | { id: string; deletedAt: string | null }
      | undefined;
    expect(row?.id).toBe("a2");
    expect(row?.deletedAt).toBeTruthy();

    const list = await ctx.app.inject({ method: "GET", url: "/articles" });
    const ids = (rows(list) as Array<{ id: string }>).map((d) => d.id);
    expect(ids).not.toContain("a2");

    const memberRestore = await ctx.app.inject({ method: "POST", url: "/articles/a2/restore", headers: as("member") });
    expect(memberRestore.statusCode).toBe(403);
    const restore = await ctx.app.inject({ method: "POST", url: "/articles/a2/restore", headers: as("admin") });
    expect(restore.statusCode).toBe(200);
    const after = await ctx.app.inject({ method: "GET", url: "/articles" });
    expect((rows(after) as Array<{ id: string }>).map((d) => d.id)).toContain("a2");
  });

  it("authors still work", async () => {
    const res = await ctx.app.inject({ method: "GET", url: "/authors" });
    expect(res.statusCode).toBe(200);
  });
});
