import { defineResource } from "@classytic/arc";
import { requireAuth, requireRoles } from "@classytic/arc/permissions";
import { type Ticket, ticketAdapter } from "./db.ts";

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
});

export const resources = [ticketResource];
