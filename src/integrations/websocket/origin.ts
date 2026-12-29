/**
 * Which web pages may open a socket.
 *
 * CORS does not cover WebSocket: a browser lets any page connect to any server, sends the user's
 * cookies with the upgrade, and leaves the decision to the server, which has only the `Origin`
 * header to go by. Unchecked, another site could read a signed-in user's socket.
 *
 * Test: tests/integrations/websocket/origin.test.ts.
 */

import type { FastifyInstance, FastifyRequest, preHandlerAsyncHookHandler } from "fastify";
import { hasExplicitCorsOrigins } from "../../utils/corsOrigins.js";
import { ForbiddenError } from "../../utils/errors.js";

const ORIGIN_SHAPE = /^[a-z][a-z0-9+.-]*:\/\/[^/\s]+$/i;

/** The browser's spelling of an origin: lower case, no default port, no trailing slash. */
function normalizeOrigin(entry: string): string {
  if (entry === "null") return entry;
  const bare = entry.replace(/\/$/, "");
  if (!ORIGIN_SHAPE.test(bare)) {
    throw new Error(
      `[arc-websocket] allowedOrigins: "${entry}" is not an origin. ` +
        "Give the scheme and host, e.g. 'https://app.example.com'.",
    );
  }
  const { origin } = new URL(bare);
  // A scheme URL does not know (capacitor://localhost) has the origin "null".
  return origin === "null" ? bare.toLowerCase() : origin;
}

function isSameHost(origin: string, request: FastifyRequest): boolean {
  try {
    const page = new URL(origin);
    return page.host !== "" && page.host === new URL(`${page.protocol}//${request.host}`).host;
  } catch {
    return false;
  }
}

/**
 * A `preHandler` that answers 403 before the upgrade when the page's origin is not allowed.
 * No `Origin` header (a native or server client) and the server's own host always pass. Otherwise
 * `allowedOrigins` decides, or without it the answer the app's CORS policy gave this request:
 * @fastify/cors has set its headers by now, whatever form its `origin` takes.
 */
export function createOriginGuard(
  fastify: FastifyInstance,
  allowedOrigins: readonly string[] | "*" | undefined,
): preHandlerAsyncHookHandler {
  const listed =
    allowedOrigins === undefined || allowedOrigins === "*"
      ? undefined
      : new Set(allowedOrigins.map(normalizeOrigin));

  return async (request, reply) => {
    const { origin, cookie } = request.headers;
    if (allowedOrigins === "*" || origin === undefined || isSameHost(origin, request)) return;

    let allowed: boolean;
    if (listed) {
      allowed = listed.has(origin.toLowerCase());
    } else {
      const answer = reply.getHeader("access-control-allow-origin");
      // "Any origin" without credentials lets a page call this API, but not as the signed-in
      // user, and a browser cannot leave the cookies off a socket.
      const asUser =
        answer !== "*" && reply.getHeader("access-control-allow-credentials") === "true";
      allowed =
        (answer === origin && hasExplicitCorsOrigins(fastify)) ||
        ((answer === origin || answer === "*") && (cookie === undefined || asUser));
    }
    if (allowed) return;

    request.log.warn(
      { origin, host: request.host },
      "[arc-websocket] refused a connection from another site. If it is yours, add the origin to " +
        "`allowedOrigins` (or to `cors.origin`); behind a proxy that rewrites Host, set `trustProxy`.",
    );
    throw new ForbiddenError("This origin may not open a WebSocket connection.");
  };
}
