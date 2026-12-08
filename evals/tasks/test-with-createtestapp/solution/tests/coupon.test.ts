import { createTestApp, expectArc, type TestAppContext } from "@classytic/arc/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resources } from "../src/resources.ts";

let ctx: TestAppContext;

beforeAll(async () => {
  ctx = await createTestApp({ resources, db: false });
  ctx.auth!.register("admin", { user: { id: "u-admin", roles: ["admin"] } });
  ctx.auth!.register("member", { user: { id: "u-member", roles: ["user"] } });
});
afterAll(() => ctx.close());

const coupon = { id: "c-1", code: "SPRING10", percentOff: 10 };

describe("coupons", () => {
  it("a signed-in user can list", async () => {
    const res = await ctx.app.inject({ method: "GET", url: "/coupons", headers: ctx.auth!.as("member").headers });
    expectArc(res).ok(200);
  });

  it("signed-out callers cannot create", async () => {
    const res = await ctx.app.inject({ method: "POST", url: "/coupons", payload: coupon });
    expectArc(res).unauthorized();
  });

  it("non-admins cannot create", async () => {
    const res = await ctx.app.inject({
      method: "POST",
      url: "/coupons",
      headers: ctx.auth!.as("member").headers,
      payload: coupon,
    });
    expectArc(res).forbidden();
  });

  it("an admin creates one and it is listed", async () => {
    const res = await ctx.app.inject({
      method: "POST",
      url: "/coupons",
      headers: ctx.auth!.as("admin").headers,
      payload: coupon,
    });
    expectArc(res).ok(201);
    const list = await ctx.app.inject({ method: "GET", url: "/coupons", headers: ctx.auth!.as("member").headers });
    const body = list.json() as { data?: Array<{ code: string }>; docs?: Array<{ code: string }> };
    expect((body.data ?? body.docs ?? []).map((c) => c.code)).toContain("SPRING10");
  });
});
