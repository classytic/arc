import { defineResource } from "@classytic/arc";
import { requireAuth, requireRoles } from "@classytic/arc/permissions";
import { type Project, projectAdapter } from "./db.ts";

export const projectResource = defineResource<Project>({
  name: "project",
  idField: "id",
  adapter: projectAdapter,
  permissions: {
    list: requireAuth(),
    get: requireAuth(),
    create: requireAuth(),
    update: requireAuth(),
    delete: requireRoles(["admin"]),
  },
});

export const resources = [projectResource];
