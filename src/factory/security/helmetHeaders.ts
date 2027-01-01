import type { FastifyInstance, FastifyPluginAsync } from "fastify";
import type { HelmetOptions } from "../types/security.js";

/**
 * Register `@fastify/helmet`, computing its headers once. The plugin parses the whole policy again
 * for every request although the answer never changes. It keeps the work wherever the answer can
 * differ: CSP nonces, a directive that is a function, and a route with its own `helmet` config.
 */
export async function registerHelmet(
  fastify: FastifyInstance,
  plugin: FastifyPluginAsync<HelmetOptions>,
  options: HelmetOptions,
): Promise<void> {
  if (options.global === false || options.enableCSPNonces || holdsFunction(options)) {
    await fastify.register(plugin, options);
    return;
  }
  await fastify.register(plugin, { ...options, global: false });

  let headers: Array<[name: string, value: number | string | readonly string[]]> | undefined;
  fastify.addHook("onRequest", (request, reply, done) => {
    if ((request.routeOptions.config as { helmet?: unknown }).helmet !== undefined) return done();
    if (headers) {
      for (const [name, value] of headers) reply.raw.setHeader(name, value);
      return done();
    }
    const before = new Set(reply.raw.getHeaderNames());
    (reply as unknown as { helmet: () => void }).helmet();
    headers = Object.entries(reply.raw.getHeaders()).flatMap(([name, value]) =>
      value === undefined || before.has(name) ? [] : [[name, value]],
    );
    done();
  });
}

function holdsFunction(value: unknown): boolean {
  if (typeof value === "function") return true;
  return typeof value === "object" && value !== null && Object.values(value).some(holdsFunction);
}
