import { randomUUID } from "node:crypto";
import { defineResource } from "@classytic/arc";
import { parsed, routeInput } from "@classytic/arc/core";
import { requireRoles } from "@classytic/arc/permissions";
import { z } from "zod";
import { type Payment, paymentAdapter, paymentRepo } from "./db.ts";

const billing = requireRoles(["billing"]);
const chargeBody = z.object({ invoiceId: z.string().min(1), amount: z.number().int().positive() });

export const paymentResource = defineResource<Payment>({
  name: "payment",
  idField: "id",
  adapter: paymentAdapter,
  crud: { list: true, get: true },
  permissions: { list: billing, get: billing },
  routes: [
    {
      method: "POST",
      path: "/charge",
      permissions: billing,
      config: { idempotency: { required: true } },
      ...routeInput({ body: chargeBody }),
      handler: async (ctx) => {
        const body = parsed(chargeBody, ctx.body);
        const payment = await paymentRepo.create({ id: randomUUID(), ...body });
        return { data: payment, status: 201 };
      },
    },
  ],
});

export const resources = [paymentResource];
