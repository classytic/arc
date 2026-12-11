/**
 * A Fastify request as a Web `Request` — for handlers written against the
 * Fetch API (Better Auth, an MCP handler, an AI chat stream, a webhook
 * verifier). One converter, so every such handler sees the same URL, headers
 * and body.
 */

import type { FastifyReply, FastifyRequest } from "fastify";

export interface ToWebRequestOptions {
  /** Cancellation for the handler — e.g. {@link disconnectSignal} of the reply. */
  signal?: AbortSignal;
  /** Send the body. Default true; `false` for a handler that reads only the URL and headers. */
  body?: boolean;
  /** Adjust the headers before the request is built — e.g. set a server-owned header. */
  headers?: (headers: Headers) => void;
}

/**
 * The request as a Web `Request`:
 * - the URL keeps the `Host` port (Fastify's `hostname` drops it, and a
 *   handler that derives its own origin from the URL then mismatches);
 * - repeated headers stay repeated;
 * - the body is the exact bytes when the route has `config: { rawBody: true }`
 *   (signature checks need them), else the parsed body re-encoded as JSON,
 *   form or text. A body that cannot be re-encoded (multipart without
 *   `rawBody`) is left off with a warning;
 * - `clone()` works after the body was read, which undici refuses otherwise.
 */
export function toWebRequest(request: FastifyRequest, options: ToWebRequestOptions = {}): Request {
  const url = `${request.protocol ?? "http"}://${request.host || "localhost"}${request.url}`;
  const headers = webHeaders(request);
  options.headers?.(headers);
  const body = options.body === false ? undefined : bodyOf(request);
  const init: RequestInit = {
    method: request.method,
    headers,
    ...(body !== undefined ? { body } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
  };
  const webRequest = new Request(url, init);
  // The init's body is a reusable string / Buffer: rebuild from it.
  Object.defineProperty(webRequest, "clone", {
    configurable: true,
    writable: true,
    value: (): Request => new Request(url, init),
  });
  return webRequest;
}

/**
 * Aborted when the client goes away before the response finished — pass it
 * as {@link ToWebRequestOptions.signal} so a long handler (a model call, a
 * stream) stops instead of running for nobody.
 */
export function disconnectSignal(reply: FastifyReply): AbortSignal {
  const controller = new AbortController();
  reply.raw.once("close", () => {
    // `writableEnded`, not `writableFinished`: some transports emit `close` before `finish`.
    if (!reply.raw.writableEnded) controller.abort(new Error("client disconnected"));
  });
  return controller.signal;
}

/** Fastify's headers as `Headers`, a repeated header kept repeated. */
export function webHeaders(request: FastifyRequest): Headers {
  const headers = new Headers();
  for (const [key, value] of Object.entries(request.headers)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) for (const v of value) headers.append(key, v);
    else headers.set(key, value);
  }
  return headers;
}

function bodyOf(request: FastifyRequest): string | Buffer | undefined {
  if (request.method === "GET" || request.method === "HEAD" || request.body == null) {
    return undefined;
  }
  if (request.rawBody) return request.rawBody;
  // A string body is the exact bytes a string parser kept (a form body included): never re-encode it.
  if (typeof request.body === "string") return request.body;
  const mediaType = request.mediaType ?? "";
  if (mediaType === "application/x-www-form-urlencoded") {
    const params = new URLSearchParams();
    for (const [k, v] of Object.entries(request.body as Record<string, unknown>)) {
      if (v != null) params.set(k, String(v));
    }
    return params.toString();
  }
  // Fastify parses a body without a content-type as JSON.
  if (mediaType.includes("application/json") || mediaType.startsWith("text/") || !mediaType) {
    return JSON.stringify(request.body);
  }
  request.log?.warn?.("toWebRequest: cannot re-encode a %s body without rawBody", mediaType);
  return undefined;
}
