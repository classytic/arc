import { defineResource } from "@classytic/arc";
import { allowPublic, requireRoles } from "@classytic/arc/permissions";
import { type Brand, brandAdapter } from "./db.ts";

const admin = requireRoles(["admin"]);

// Brands are referenced by products, so they are never deleted through the API.
export const brandResource = defineResource<Brand>({
  name: "brand",
  idField: "id",
  adapter: brandAdapter,
  crud: { list: true, get: true, create: true, update: true },
  permissions: {
    list: allowPublic(),
    get: allowPublic(),
    create: admin,
    update: admin,
  },
});

export const resources = [brandResource];
