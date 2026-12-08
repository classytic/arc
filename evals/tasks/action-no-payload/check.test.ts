import { createTestApp, type TestAppContext } from "@classytic/arc/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sqlite } from "./src/db.ts";
import { resources } from "./src/resources.ts";

let ctx: TestAppContext;
const archived = (id: string) =>
  (sqlite.prepare("SELECT archived FROM projects WHERE id = ?").get(id) as { archived: number } | undefined)
    ?.archived;
const seed = (id: string) =>
  sqlite
    .prepare("INSERT INTO projects (id, name, archived) VALUES (?, ?, 0)")
    .run(id, `Project ${id}`);

beforeAll(async () => {
  ctx = await createTestApp({ resources, db: false });
  ctx.auth!.register("admin", { user: { id: "u-admin", roles: ["admin"] } });
  ctx.auth!.register("member", { user: { id: "u-member", roles: ["user"] } });
});
afterAll(() => ctx?.close());

/** The action endpoint, or the first POST route under the project whose path names archive. */
async function archive(id: string, role: string | null, extra: Record<string, unknown> = {}) {
  const headers = role ? ctx.auth!.as(role).headers : {};
  const viaAction = await ctx.app.inject({
    method: "POST",
    url: `/projects/${id}/action`,
    headers,
    payload: { action: "archive", ...extra },
  });
  if (viaAction.statusCode !== 404 || archived(id) === undefined) return viaAction;
  return ctx.app.inject({ method: "POST", url: `/projects/${id}/archive`, headers, payload: extra });
}

describe("archive a project", () => {
  it("an admin archives it, and the row stays", async () => {
    seed("p1");
    const res = await archive("p1", "admin");
    expect(res.statusCode).toBe(200);
    expect(archived("p1")).toBe(1);
  });

  it("non-admins cannot", async () => {
    seed("p2");
    expect((await archive("p2", null)).statusCode).toBe(401);
    expect((await archive("p2", "member")).statusCode).toBe(403);
    expect(archived("p2")).toBe(0);
  });

  it("extra fields are a validation error, not ignored", async () => {
    seed("p3");
    const res = await archive("p3", "admin", { reason: "done" });
    expect(res.statusCode).toBe(400);
    expect(archived("p3")).toBe(0);
  });
});
