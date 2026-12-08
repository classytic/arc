import { createApp } from "@classytic/arc/factory";
import { resources } from "./resources.ts";

export async function buildApp() {
  return createApp({
    resources,
    auth: { type: "jwt", jwt: { secret: process.env.JWT_SECRET ?? "dev-secret-change-me-32-chars-min" } },
  });
}
