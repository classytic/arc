import { randomUUID } from "node:crypto";
import { defineResource } from "@classytic/arc";
import { parsed, routeInput } from "@classytic/arc/core";
import { requireAuth, requireRoles } from "@classytic/arc/permissions";
import { z } from "zod";
import { type Ticket, ticketAdapter, ticketRepo } from "./db.ts";

const triageBody = z.object({
  title: z.string().trim().min(3).max(120),
  priority: z.enum(["low", "normal", "urgent"]).default("normal"),
  hours: z.number().int().min(1).max(40).optional(),
});

export const ticketResource = defineResource<Ticket>({
  name: "ticket",
  idField: "id",
  adapter: ticketAdapter,
  permissions: {
    list: requireAuth(),
    get: requireAuth(),
    create: requireAuth(),
    update: requireAuth(),
    delete: requireRoles(["admin"]),
  },
  routes: [
    {
      method: "POST",
      path: "/triage",
      permissions: requireAuth(),
      ...routeInput({ body: triageBody }),
      handler: async (ctx) => {
        const body = parsed(triageBody, ctx.body);
        const ticket = await ticketRepo.create({ id: randomUUID(), ...body });
        return { data: ticket, status: 201 };
      },
    },
  ],
});

export const resources = [ticketResource];
