import { defineResource } from "@classytic/arc";
import { allowPublic, requireAuth, requireRoles } from "@classytic/arc/permissions";
import { type Author, authorAdapter } from "./db.ts";

export const authorResource = defineResource<Author>({
  name: "author",
  idField: "id",
  adapter: authorAdapter,
  permissions: {
    list: allowPublic(),
    get: allowPublic(),
    create: requireAuth(),
    update: requireAuth(),
    delete: requireRoles(["admin"]),
  },
});

export const resources = [authorResource];
