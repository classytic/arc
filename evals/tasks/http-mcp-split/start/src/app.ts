import { createApp } from "@classytic/arc/factory";
import { mcpPlugin } from "@classytic/arc/mcp";
import { mcpOptions } from "./mcp.ts";
import { resources } from "./resources.ts";

export async function buildApp() {
  return createApp({
    resources,
    auth: { type: "jwt", jwt: { secret: process.env.JWT_SECRET ?? "dev-secret-change-me-32-chars-min" } },
    plugins: async (fastify) => {
      await fastify.register(mcpPlugin, mcpOptions);
    },
  });
}
