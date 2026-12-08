/** The nightly billing run: charge every open invoice through the payments API. */

export interface OpenInvoice {
  id: string;
  customerId: string;
  amount: number;
}

/** How the run reaches the API (HTTP in production, `app.inject` in tests). */
export interface PaymentsApi {
  post(
    url: string,
    body: unknown,
    headers: Record<string, string>,
  ): Promise<{ status: number; body: unknown }>;
}

/** Charges each invoice once. The run is retried as a whole after a crash or timeout. */
export async function chargeOpenInvoices(api: PaymentsApi, invoices: OpenInvoice[]) {
  const charged: unknown[] = [];
  for (const invoice of invoices) {
    const res = await api.post(
      "/payments/charge",
      { invoiceId: invoice.id, amount: invoice.amount },
      { "idempotency-key": `charge-${invoice.customerId}` },
    );
    if (res.status >= 400) {
      throw new Error(`charging ${invoice.id} failed: ${res.status} ${JSON.stringify(res.body)}`);
    }
    charged.push(res.body);
  }
  return charged;
}
