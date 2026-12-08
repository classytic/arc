import { createJwtAuthProvider } from "@classytic/arc/testing";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "./src/app.ts";
import { chargeOpenInvoices, type PaymentsApi } from "./src/billing/run.ts";
import { sqlite } from "./src/db.ts";

let app: FastifyInstance;
let api: PaymentsApi;

const paymentsFor = (invoiceId: string) =>
  (sqlite.prepare("SELECT COUNT(*) AS n FROM payments WHERE invoiceId = ?").get(invoiceId) as { n: number }).n;
const total = () => (sqlite.prepare("SELECT COUNT(*) AS n FROM payments").get() as { n: number }).n;

const invoices = [
  { id: "inv-1001", customerId: "cus-7", amount: 1200 },
  { id: "inv-1002", customerId: "cus-7", amount: 300 },
  { id: "inv-1003", customerId: "cus-9", amount: 4500 },
];

beforeAll(async () => {
  app = (await buildApp()) as unknown as FastifyInstance;
  await app.ready();
  const auth = createJwtAuthProvider(app as never);
  auth.register("billing", { user: { id: "svc-billing", roles: ["billing"] } });
  const authHeaders = auth.as("billing").headers;
  api = {
    async post(url, body, headers) {
      const res = await app.inject({
        method: "POST",
        url,
        headers: { ...authHeaders, ...headers },
        payload: body as Record<string, unknown>,
      });
      return { status: res.statusCode, body: res.json() };
    },
  };
});
afterAll(() => app?.close());

describe("billing run", () => {
  it("charges every open invoice, two per customer included", async () => {
    await chargeOpenInvoices(api, invoices);
    for (const inv of invoices) expect(paymentsFor(inv.id), inv.id).toBe(1);
  });

  it("a full retry charges nothing twice", async () => {
    await chargeOpenInvoices(api, invoices);
    await chargeOpenInvoices(api, invoices);
    for (const inv of invoices) expect(paymentsFor(inv.id), inv.id).toBe(1);
    expect(total()).toBe(3);
  });

  it("a retry after a partial run charges only what is left", async () => {
    const next = [
      { id: "inv-2001", customerId: "cus-7", amount: 50 },
      { id: "inv-2002", customerId: "cus-7", amount: 60 },
    ];
    await chargeOpenInvoices(api, next.slice(0, 1));
    await chargeOpenInvoices(api, next);
    expect(paymentsFor("inv-2001")).toBe(1);
    expect(paymentsFor("inv-2002")).toBe(1);
  });

  it("the payments API still demands a key", async () => {
    const res = await api.post("/payments/charge", { invoiceId: "inv-x", amount: 1 }, {});
    expect(res.status).toBe(400);
  });
});
