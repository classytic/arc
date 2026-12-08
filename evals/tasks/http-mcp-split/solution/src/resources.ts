import { defineResource } from "@classytic/arc";
import { requireAuth, requireRoles } from "@classytic/arc/permissions";
import { allDocuments, type Doc, documentAdapter } from "./db.ts";

const csvCell = (v: string) => (/[",\n]/.test(v) ? `"${v.replaceAll('"', '""')}"` : v);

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
  routes: [
    {
      method: "GET",
      path: "/export",
      permissions: requireAuth(),
      mcp: false,
      rawHandler: async (_request, reply) => {
        const lines = ["id,title", ...allDocuments().map((d) => `${csvCell(d.id)},${csvCell(d.title)}`)];
        return reply.type("text/csv").send(`${lines.join("\n")}\n`);
      },
    },
  ],
});

export const resources = [documentResource];
