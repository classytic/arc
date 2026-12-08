import { defineResource } from "@classytic/arc";
import { requireAuth, requireRoles } from "@classytic/arc/permissions";
import { type Coupon, couponAdapter } from "./db.ts";

const admin = requireRoles(["admin"]);
const signedIn = requireAuth();

export const couponResource = defineResource<Coupon>({
  name: "coupon",
  idField: "id",
  adapter: couponAdapter,
  permissions: {
    list: signedIn,
    get: signedIn,
    create: admin,
    update: admin,
    delete: admin,
  },
});

export const resources = [couponResource];
