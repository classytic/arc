import {
  markRateLimitingDisabled,
  registerRateLimitStoreStatus,
  resolveResourceRateLimiter,
} from "../permissions/resourceRateLimit.js";
/**
 * Security & performance plugin registration for createApp — the
 * ORCHESTRATOR. Decides which plugins register, in which order, and how
 * warnings surface. The policies and pure option-building live in
 * `./security/` so each is unit-testable without a Fastify instance:
 *
 *   - `security/pluginLoader.ts` — optional-dep registry + loader
 *   - `security/cors.ts`         — CORS policy (prod-origin warning,
 *     wildcard+credentials boot throw, arc header merges, preflight cache)
 *   - `security/rateLimit.ts`    — `plan` / `skipPaths` sugar →
 *     @fastify/rate-limit primitives
 *
 * Registration order (helmet → cors → rate-limit → utility) is load-
 * bearing and stays here.
 */

import type { FastifyInstance } from "fastify";
import { markExplicitCorsOrigins } from "../utils/corsOrigins.js";
import { corsMissingRouteMethods, resolveCorsOptions } from "./security/cors.js";
import { loadPlugin, preflightPlugins } from "./security/pluginLoader.js";
import { buildRateLimitOpts, installIpCeiling, resolveIpCeiling } from "./security/rateLimit.js";
import { applyRateLimitStoreFallback } from "./security/rateLimitStore.js";
import { underPressureOptions } from "./security/underPressure.js";
import type { CreateAppOptions } from "./types/index.js";

// Re-exported from this module's historical home — createApp, registerArcPlugins,
// and host code import the loader from here.
export { loadPlugin, preflightPlugins };

/**
 * Register security plugins (Helmet, CORS, Rate Limiting).
 * All enabled by default — set to `false` to opt out.
 */
export async function registerSecurityPlugins(
  fastify: FastifyInstance,
  config: CreateAppOptions,
): Promise<void> {
  /**
   * Resolve every enabled plugin's package FIRST, so a pruned peer set is one
   * error listing all of them rather than one restart per package.
   */
  await preflightPlugins(config as Record<string, unknown>);

  // Helmet — security headers
  if (config.helmet !== false) {
    const helmet = await loadPlugin("helmet");
    await fastify.register(helmet, (config.helmet ?? {}) as Record<string, unknown>);
    fastify.log.debug("Helmet (security headers) enabled");
  } else {
    fastify.log.warn("Helmet disabled - security headers not applied");
  }

  // CORS — cross-origin requests. ALL policy (prod-origin warning, the
  // wildcard+credentials boot throw, arc protocol/exposed header merges,
  // preflight max-age default) lives in security/cors.ts as a pure function.
  if (config.cors !== false) {
    const cors = await loadPlugin("cors");
    const {
      options: corsOptions,
      warnings,
      methodsWarned,
      explicitOrigins,
    } = resolveCorsOptions(config);
    if (explicitOrigins) markExplicitCorsOrigins(fastify);
    for (const warning of warnings) {
      fastify.log.warn(warning);
    }
    await fastify.register(cors, corsOptions);

    // Route-aware methods check: a preflight for a verb outside the resolved
    // `methods` fails in the browser with nothing on the server. Collect the
    // verbs routes actually register and warn once at boot for any the CORS
    // config omits (e.g. `origin: true` without credentials keeps
    // @fastify/cors's GET,HEAD,POST while CRUD routes answer PATCH/DELETE).
    const routeMethods = new Set<string>();
    fastify.addHook("onRoute", (route) => {
      for (const method of [route.method].flat()) routeMethods.add(String(method));
    });
    fastify.addHook("onReady", async () => {
      if (methodsWarned) return;
      const missing = corsMissingRouteMethods(corsOptions, routeMethods);
      if (missing.length === 0) return;
      fastify.log.warn(
        `CORS \`methods\` omit ${missing.join(", ")}, which registered routes use: ` +
          "cross-origin requests on those verbs fail their browser preflight. " +
          "Declare cors.methods (e.g. ['GET','HEAD','POST','PUT','PATCH','DELETE','OPTIONS']) " +
          "or set cors.origin to an explicit allow-list so arc allows its route verbs. " +
          "Ignore this if those routes are same-origin only.",
      );
    });
    fastify.log.debug("CORS enabled");
  } else {
    fastify.log.warn("CORS disabled");
  }

  // Rate limiting — DDoS protection
  if (config.rateLimit !== false) {
    const rateLimit = await loadPlugin("rateLimit");
    // A shared store (Redis / custom) answers through a bounded call with an
    // in-memory fallback (`storeFallback`, security/rateLimitStore.ts): an
    // outage limits per instance instead of hanging or 500-ing every request.
    const rateLimitInput = config.rateLimit ?? { max: 100, timeWindow: "1 minute" };
    const storeSetup = await applyRateLimitStoreFallback(
      buildRateLimitOpts(rateLimitInput),
      fastify.log,
      { pluginTimeoutMs: fastify.initialConfig.pluginTimeout },
    );
    const rateLimitOpts = storeSetup.options;
    await fastify.register(rateLimit, rateLimitOpts);
    // Connect before taking traffic (bounded by warmupMs; a slow store starts degraded).
    const { warmup, status } = storeSetup;
    if (warmup) fastify.addHook("onReady", () => warmup());
    if (status) registerRateLimitStoreStatus(fastify, status);
    // Default key = per user at preHandler; the early per-IP ceiling rides on the same
    // registration (security/rateLimit.ts says why not a second one).
    installIpCeiling(fastify, resolveIpCeiling(rateLimitInput), rateLimitOpts);

    // Shared = the host's `redis` or `store` VALUE (arc always hands the plugin a store
    // class, so its presence says nothing). `{ redis: maybeClient }` with a client that
    // failed to build is not shared: a distributed boot with per-replica counters refuses.
    const hasStore = storeSetup.shared;
    resolveResourceRateLimiter(fastify, hasStore ? "shared" : "memory");
    if (!hasStore) {
      if (config.runtime === "distributed") {
        throw new Error(
          "[Arc] runtime: 'distributed' with rate limiting requires a shared store.\n" +
            "Provide rateLimit: { redis: ioredisClient } (or { store: CustomStore }) or disable rate limiting: rateLimit: false",
        );
      } else if (config.preset === "production") {
        fastify.log.warn(
          "Rate limiting is using in-memory store. In multi-instance deployments, " +
            "each instance tracks limits independently. Configure a Redis store for distributed rate limiting.",
        );
      }
    }

    fastify.log.debug("Rate limiting enabled");
  } else {
    fastify.log.warn("Rate limiting disabled");
    markRateLimitingDisabled(fastify);
  }
}

/**
 * Register performance and utility plugins (Under Pressure, Sensible, Multipart, Raw Body).
 */
export async function registerUtilityPlugins(
  fastify: FastifyInstance,
  config: CreateAppOptions,
): Promise<void> {
  // Compression warning — only for production
  if (config.preset === "production") {
    fastify.log.warn(
      "Response compression is not enabled (Fastify 5 stream issues). " +
        "Use a reverse proxy (Nginx, Caddy, Cloudflare) for gzip/brotli in production.",
    );
  }

  // Under Pressure — load shedding + health monitoring.
  //
  // @fastify/under-pressure defaults every threshold to 0 = DISABLED: with
  // no thresholds it observes but never sheds, so an overloaded process
  // keeps admitting requests until latency explodes or the heap OOMs while
  // "protection" appears enabled. Arc's default therefore configures REAL
  // event-loop thresholds (matching the production preset). Memory
  // thresholds stay host/preset concerns — heap/RSS limits are
  // container-specific and a wrong guess sheds healthy traffic.
  if (config.underPressure !== false) {
    const underPressure = await loadPlugin("underPressure");
    const hostConfig = config.underPressure;
    const effective = hostConfig ?? {
      exposeStatusRoute: true,
      maxEventLoopDelay: 3000,
      maxEventLoopUtilization: 0.98,
    };
    // A host-supplied config with NO thresholds is monitoring-only. Fine in
    // dev; in production that's an overload-admission hole — say so once.
    const THRESHOLD_KEYS = [
      "maxEventLoopDelay",
      "maxEventLoopUtilization",
      "maxHeapUsedBytes",
      "maxRssBytes",
      "pressureHandler",
      "healthCheck",
    ] as const;
    if (
      config.preset === "production" &&
      hostConfig &&
      !THRESHOLD_KEYS.some((key) => key in hostConfig)
    ) {
      fastify.log.warn(
        "[arc] underPressure is configured without any pressure threshold " +
          "(maxEventLoopDelay / maxEventLoopUtilization / maxHeapUsedBytes / maxRssBytes) — " +
          "it will monitor but never shed load. Set at least an event-loop threshold, " +
          "and size heap/RSS limits from your container memory limit.",
      );
    }
    await fastify.register(underPressure, underPressureOptions(fastify, effective));
    fastify.log.debug("Health monitoring (under-pressure) enabled");
  }

  // Sensible — HTTP helpers
  if (config.sensible !== false) {
    const sensible = await loadPlugin("sensible");
    await fastify.register(sensible);
    fastify.log.debug("Sensible (HTTP helpers) enabled");
  }

  // Multipart — file uploads (optional dep)
  if (config.multipart !== false) {
    const multipart = await loadPlugin("multipart", fastify.log);
    if (multipart) {
      // Busboy defaults `fields` and `parts` to Infinity — an unauthenticated
      // multipart body with millions of tiny fields is a memory/CPU
      // amplification vector even with fileSize capped. Cap every dimension;
      // hosts override per key (limits are DEEP-merged so overriding
      // `fileSize` doesn't silently drop the `fields`/`parts` caps).
      const hostMultipart =
        typeof config.multipart === "object" && config.multipart !== null
          ? (config.multipart as Record<string, unknown> & {
              limits?: Record<string, unknown>;
            })
          : {};
      await fastify.register(multipart, {
        throwFileSizeLimit: true,
        ...hostMultipart,
        limits: {
          fileSize: 10 * 1024 * 1024,
          files: 10,
          fields: 100,
          parts: 120, // files + fields + slack
          ...hostMultipart.limits,
        },
      });
      fastify.log.debug("Multipart (file uploads) enabled");
    }
  }

  // Raw body — webhooks (optional dep)
  if (config.rawBody !== false) {
    const rawBody = await loadPlugin("rawBody", fastify.log);
    if (rawBody) {
      await fastify.register(rawBody, {
        field: "rawBody",
        global: false,
        encoding: "utf8",
        runFirst: true,
        ...config.rawBody,
      });
      fastify.log.debug("Raw body parsing enabled");
    }
  }
}
