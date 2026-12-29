/**
 * Whether this app's CORS policy names its origins (a string, a list, a pattern) or accepts any.
 * The answer @fastify/cors puts on a reply looks the same either way: the caller's origin.
 */

import type { FastifyInstance } from "fastify";

/** Keyed by the HTTP server, which every encapsulated instance of one app shares. */
const explicitOrigins = new WeakSet<object>();

/** Called by `createApp` when `cors.origin` is an explicit allow-list. */
export function markExplicitCorsOrigins(fastify: FastifyInstance): void {
  explicitOrigins.add(fastify.server);
}

/** `false` for a reflect-any policy, and for CORS a host registered itself (arc cannot see that one). */
export function hasExplicitCorsOrigins(fastify: FastifyInstance): boolean {
  return explicitOrigins.has(fastify.server);
}
