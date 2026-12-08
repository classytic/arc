import { defineResource } from "@classytic/arc";
import { allowPublic, requireAuth, requireRoles } from "@classytic/arc/permissions";
import { type Article, articleAdapter, type Author, authorAdapter } from "./db.ts";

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

const adminOnly = requireRoles(["admin"]);

export const articleResource = defineResource<Article>({
  name: "article",
  idField: "id",
  adapter: articleAdapter,
  presets: ["softDelete"],
  permissions: {
    list: allowPublic(),
    get: allowPublic(),
    create: adminOnly,
    update: adminOnly,
    delete: adminOnly,
  },
});

export const resources = [authorResource, articleResource];
