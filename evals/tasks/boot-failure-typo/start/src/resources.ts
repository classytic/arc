import { defineResource } from "@classytic/arc";
import { allowPublic, requireRoles } from "@classytic/arc/permissions";
import { type Product, productAdapter } from "./db.ts";
import { catalogPaging } from "./paging.ts";

const admin = requireRoles(["admin"]);

export const productResource = defineResource<Product>({
  name: "product",
  idField: "id",
  adapter: productAdapter,
  ...catalogPaging,
  permissions: {
    list: allowPublic(),
    get: allowPublic(),
    create: admin,
    update: admin,
    delete: admin,
  },
});

export const resources = [productResource];
