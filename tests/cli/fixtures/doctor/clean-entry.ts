import { z } from "zod";
import { defineResource } from "../../../../src/core/defineResource.js";
import { routeInput } from "../../../../src/core/routeInput.js";
import { requireAuth } from "../../../../src/permissions/index.js";

export const ledger = defineResource({
  name: "ledger",
  crud: false,
  routes: [
    {
      method: "POST",
      path: "/close",
      permissions: requireAuth(),
      ...routeInput({ body: z.strictObject({ period: z.string() }) }),
      config: { idempotency: { required: true } },
      handler: async () => ({ data: { closed: true } }),
    },
  ],
});
