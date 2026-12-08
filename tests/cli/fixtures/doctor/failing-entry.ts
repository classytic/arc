import { defineResource } from "../../../../src/core/defineResource.js";
import { requireAuth } from "../../../../src/permissions/index.js";

export const loose = defineResource({
  name: "loose",
  crud: false,
  strictPermissions: false,
  routes: [
    {
      method: "GET",
      path: "/ping",
      permissions: requireAuth(),
      handler: async () => ({ data: { ok: true } }),
    },
  ],
});
