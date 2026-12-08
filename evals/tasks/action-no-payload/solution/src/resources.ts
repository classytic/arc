import { defineResource } from "@classytic/arc";
import { noPayloadSchema } from "@classytic/arc/core";
import { requireAuth, requireRoles } from "@classytic/arc/permissions";
import { type Project, projectAdapter, projectRepo } from "./db.ts";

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
  actions: {
    archive: {
      schema: noPayloadSchema,
      permissions: requireRoles(["admin"]),
      handler: async (id) => projectRepo.update(id, { archived: true }),
    },
  },
});

export const resources = [projectResource];
