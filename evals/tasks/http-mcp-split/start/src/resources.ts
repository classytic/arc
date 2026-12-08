import { defineResource } from "@classytic/arc";
import { requireAuth, requireRoles } from "@classytic/arc/permissions";
import { type Doc, documentAdapter } from "./db.ts";

export const documentResource = defineResource<Doc>({
  name: "document",
  idField: "id",
  adapter: documentAdapter,
  permissions: {
    list: requireAuth(),
    get: requireAuth(),
    create: requireAuth(),
    update: requireAuth(),
    delete: requireRoles(["admin"]),
  },
});

export const resources = [documentResource];
