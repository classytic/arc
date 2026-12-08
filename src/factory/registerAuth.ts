/**
 * Authentication registration for createApp.
 *
 * Extracted from createApp step 9: scope decoration, auth strategy,
 * elevation plugin, and error handler.
 */

import { isDevelopmentOrTestEnv } from "@classytic/primitives/environment";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { ErrorHandlerOptions, ErrorMapper } from "../plugins/errorHandler.js";
import { PUBLIC_SCOPE } from "../scope/types.js";
import { runObservingSend } from "../utils/observeSend.js";
import type { CreateAppOptions } from "./types/index.js";

type PluginTracker = (name: string, opts?: Record<string, unknown>) => void;

/**
 * Decorate request.scope with PUBLIC_SCOPE default.
 * Every request starts as public; auth hooks upgrade it.
 */
export function decorateRequestScope(fastify: FastifyInstance): void {
  // Initial value is `null` — the onRequest hook below sets the real
  // default (`PUBLIC_SCOPE`) per-request. Using `null` here, not the
  // public scope literal, avoids Fastify 5's reference-type sharing bug
  // (a single mutable scope object would otherwise be shared across
  // concurrent requests under high concurrency, since `decorateRequest`
  // copies the reference, not the value).
  //
  // Fastify's `decorateRequest` overload set narrows the value parameter
  // against the augmented `FastifyRequest.scope` shape and rejects raw
  // `null`. Reach the second-overload via the `as unknown as` cast — one
  // narrow, documented boundary instead of a non-null assertion at the
  // call site.
  (fastify.decorateRequest as (name: string, value: unknown) => void)("scope", null);
  fastify.addHook("onRequest", async (request) => {
    if (!request.scope) {
      request.scope = PUBLIC_SCOPE;
    }
  });
}

/**
 * Register the configured auth strategy (JWT, Better Auth, Custom, or Authenticator).
 */
export async function registerAuth(
  fastify: FastifyInstance,
  config: CreateAppOptions,
  trackPlugin: PluginTracker,
): Promise<void> {
  const authConfig = config.auth;
  if (authConfig === false || !authConfig) {
    fastify.log.debug("Authentication disabled");
    return;
  }

  switch (authConfig.type) {
    case "betterAuth": {
      // Thunk form (2.22) resolves HERE — after `beforeBoot` — so adapters
      // needing a live DB (BA's mongodbAdapter) never force hosts into
      // connect-before-createApp ordering.
      const adapter =
        typeof authConfig.betterAuth === "function"
          ? await authConfig.betterAuth()
          : authConfig.betterAuth;
      const { plugin, openapi } = adapter;
      await fastify.register(plugin);
      trackPlugin("auth-better-auth");
      // arcCorePlugin is registered earlier in registerArcPlugins → arc is live here.
      const arc = fastify.arc;
      if (arc && openapi && !arc.externalOpenApiPaths.includes(openapi)) {
        arc.externalOpenApiPaths.push(openapi);
      }
      fastify.log.debug("Better Auth authentication enabled");
      break;
    }
    case "custom": {
      // biome-ignore lint/nursery/noMisusedPromises: `register` accepts an async plugin; the rule matches the callback overload.
      await fastify.register(authConfig.plugin);
      trackPlugin("auth-custom");
      fastify.log.debug("Custom authentication plugin enabled");
      break;
    }
    case "authenticator": {
      const { authenticate, optionalAuthenticate } = authConfig;
      fastify.decorate("authenticate", async (request: FastifyRequest, reply: FastifyReply) => {
        // A refusal returns the reply, which ends the lifecycle even when async send-phase
        // hooks defer the write (`reply.sent` is false then).
        const { result, answered } = await runObservingSend(reply, () =>
          authenticate(request, reply),
        );
        return answered ? reply : result;
      });
      if (!fastify.hasDecorator("optionalAuthenticate")) {
        if (optionalAuthenticate) {
          fastify.decorate(
            "optionalAuthenticate",
            async (request: FastifyRequest, reply: FastifyReply) => {
              await optionalAuthenticate(request, reply);
            },
          );
        } else {
          fastify.decorate("optionalAuthenticate", createOptionalAuthenticate(authenticate));
        }
      }
      trackPlugin("auth-authenticator");
      fastify.log.debug("Custom authenticator enabled");
      break;
    }
    case "jwt": {
      const { authPlugin } = await import("../auth/index.js");
      const { type: _, ...arcAuthOpts } = authConfig;
      await fastify.register(authPlugin, arcAuthOpts);
      trackPlugin("auth-jwt");
      fastify.log.debug("Arc authentication plugin enabled");
      break;
    }
  }
}

/**
 * Register elevation plugin (opt-in, runs after auth).
 */
export async function registerElevation(
  fastify: FastifyInstance,
  config: CreateAppOptions,
  trackPlugin: PluginTracker,
): Promise<void> {
  if (!config.elevation) return;
  const { elevationPlugin } = await import("../scope/elevation.js");
  await fastify.register(elevationPlugin, config.elevation);
  trackPlugin("arc-elevation", config.elevation as Record<string, unknown>);
  fastify.log.debug("Elevation plugin enabled");
}

/**
 * Register error handler plugin (opt-out).
 *
 * `moduleErrorMappers` — mappers shipped by composed arc modules
 * (`defineModule({ errorMappers })`), appended AFTER host-declared mappers
 * so host config keeps priority. Collected by `createApp` from the
 * pre-resolved module graph.
 */
export async function registerErrorHandler(
  fastify: FastifyInstance,
  config: CreateAppOptions,
  trackPlugin: PluginTracker,
  moduleErrorMappers?: readonly ErrorMapper[],
): Promise<void> {
  if (config.errorHandler === false) return;
  const { errorHandlerPlugin } = await import("../plugins/errorHandler.js");

  /**
   * Host keys MERGE over the derived disclosure pair, so stating one key never resets the other.
   * Disclosure is opt-in: only a `development` or `testing` preset, or with no preset an explicit
   * development/test `NODE_ENV` (`isDevelopmentOrTestEnv`), discloses. Any other preset, an
   * unrecognised `NODE_ENV` or an unset one masks. Pinned by `tests/factory/error-disclosure-defaults.test.ts`.
   */
  const disclose =
    config.preset !== undefined
      ? config.preset === "development" || config.preset === "testing"
      : isDevelopmentOrTestEnv(process.env.NODE_ENV);
  const derived: ErrorHandlerOptions = {
    includeStack: disclose,
    exposeInternalMessages: disclose,
    notFound: true,
  };
  let errorOpts: ErrorHandlerOptions =
    typeof config.errorHandler === "object" ? { ...derived, ...config.errorHandler } : derived;
  if (moduleErrorMappers && moduleErrorMappers.length > 0) {
    errorOpts = {
      ...errorOpts,
      errorMappers: [...(errorOpts.errorMappers ?? []), ...moduleErrorMappers],
    };
  }
  await fastify.register(errorHandlerPlugin, errorOpts);
  trackPlugin("arc-error-handler", errorOpts as Record<string, unknown>);
  fastify.log.debug("Arc error handler enabled");
}

// ── Internal ──

/**
 * Create an optionalAuthenticate that wraps the main authenticate function.
 * Intercepts 401/403 responses so unauthenticated requests proceed as public.
 *
 * Uses a try/catch approach first; falls back to reply proxy only when
 * the authenticator calls reply.code(401).send() instead of throwing.
 */
function createOptionalAuthenticate(
  authenticate: (request: FastifyRequest, reply: FastifyReply) => Promise<unknown>,
) {
  return async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    let intercepted = false;
    const proxyReply = new Proxy(reply, {
      get(target, prop) {
        if (prop === "code") {
          return (statusCode: number) => {
            if (statusCode === 401 || statusCode === 403) {
              intercepted = true;
              return new Proxy(target, {
                get(_t, p) {
                  if (p === "send" || p === "type" || p === "header" || p === "headers") {
                    return () => proxyReply;
                  }
                  return Reflect.get(target, p, target);
                },
              });
            }
            return target.code(statusCode);
          };
        }
        if (prop === "send" && intercepted) {
          return () => proxyReply;
        }
        if (prop === "sent") {
          return intercepted ? false : target.sent;
        }
        return Reflect.get(target, prop, target);
      },
    });

    try {
      await authenticate(request, proxyReply as FastifyReply);
    } catch {
      // Silently ignore auth errors — treat as unauthenticated
    }
  };
}
