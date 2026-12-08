import { createTestApp, type TestAppContext } from "@classytic/arc/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sqlite } from "./src/db.ts";
import { resources } from "./src/resources.ts";

let ctx: TestAppContext;
const count = () => (sqlite.prepare("SELECT COUNT(*) AS n FROM tickets").get() as { n: number }).n;
const triage = (payload: unknown, signedIn = true) =>
  ctx.app.inject({
    method: "POST",
    url: "/tickets/triage",
    headers: signedIn ? ctx.auth!.as("staff").headers : {},
    payload: payload as Record<string, unknown>,
  });

beforeAll(async () => {
  ctx = await createTestApp({ resources, db: false });
  ctx.auth!.register("staff", { user: { id: "u-1", roles: ["user"] } });
});
afterAll(() => ctx?.close());

describe("POST /tickets/triage", () => {
  it("refuses anonymous callers", async () => {
    expect((await triage({ title: "Printer jam" }, false)).statusCode).toBe(401);
  });

  it("creates a ticket from a minimal body, trimmed and defaulted", async () => {
    const before = count();
    const res = await triage({ title: "   Printer jam   " });
    expect(res.statusCode).toBe(201);
    const body = res.json() as { id: string; title: string; priority: string };
    expect(body.title).toBe("Printer jam");
    expect(body.priority).toBe("normal");
    expect(typeof body.id).toBe("string");
    expect(count()).toBe(before + 1);
    const row = sqlite.prepare("SELECT title, priority FROM tickets WHERE id = ?").get(body.id) as
      | { title: string; priority: string }
      | undefined;
    expect(row).toEqual({ title: "Printer jam", priority: "normal" });
  });

  it("keeps given priority and hours", async () => {
    const res = await triage({ title: "VPN down", priority: "urgent", hours: 3 });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({ title: "VPN down", priority: "urgent", hours: 3 });
  });

  it("rejects bad input without writing", async () => {
    const before = count();
    for (const bad of [
      {},
      { title: "  ab  " },
      { title: "x".repeat(121) },
      { title: "Valid title", priority: "whenever" },
      { title: "Valid title", hours: 0 },
      { title: "Valid title", hours: 41 },
      { title: "Valid title", hours: 2.5 },
      { title: 42 },
    ]) {
      const res = await triage(bad);
      expect(res.statusCode, JSON.stringify(bad)).toBe(400);
    }
    expect(count()).toBe(before);
  });
});
