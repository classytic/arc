/**
 * Environment Presets for createApp
 *
 * Provides sensible defaults for different environments:
 * - production: Strict security, performance optimized
 * - development: Relaxed CORS, verbose logging
 * - testing: In-memory DB, no rate limiting
 */

import type { CreateAppOptions } from "./types/index.js";

/**
 * Production preset - strict security, performance optimized
 */
export const productionPreset: Partial<CreateAppOptions> = {
  // Raw JSON logs for production (log aggregators like Datadog, CloudWatch, etc.)
  logger: {
    level: "info",
    // Redact sensitive data from logs to prevent credential leaks
    redact: {
      paths: [
        "req.headers.authorization",
        "req.headers.cookie",
        'req.headers["set-cookie"]',
        "*.password",
        "*.secret",
        "*.token",
        "*.accessToken",
        "*.refreshToken",
        "*.creditCard",
      ],
      censor: "[REDACTED]",
    },
  },
  // Fail-closed (2.24 flip; was `true` = trust EVERY proxy): a spoofed
  // X-Forwarded-* from a directly-reachable app forges request.ip
  // (rate-limit bypass, wrong audit IPs, forged proto). Hosts behind a
  // proxy/LB MUST set trustProxy explicitly (hop count, CIDR, function, or
  // a deliberate true) — createApp warns at boot when this default is
  // inherited, because behind a proxy `false` means request.ip is the LB.
  trustProxy: false,

  // Security
  helmet: {
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        styleSrc: ["'self'", "'unsafe-inline'"],
        scriptSrc: ["'self'"],
        imgSrc: ["'self'", "data:", "https:"],
      },
    },
  },

  // CORS - must be explicitly configured
  cors: {
    origin: false, // Disabled by default in production
    credentials: true,
    methods: ["GET", "POST", "PUT", "DELETE", "PATCH", "OPTIONS"],
    allowedHeaders: [
      "Content-Type",
      "Authorization",
      "Accept",
      "x-organization-id",
      "x-request-id",
    ],
  },

  // Rate limiting - strict
  rateLimit: {
    max: 100,
    timeWindow: "1 minute",
  },

  // Note: Compression not included (use proxy/CDN instead)

  // Under pressure - health monitoring
  // Note: maxEventLoopDelay is intentionally generous (3s) to avoid false 503s
  // on containerized platforms (Render, Railway, Fly.io) where event loop spikes
  // are common during cold starts and behind Cloudflare/proxy health checks.
  // Override to tighten: underPressure: { maxEventLoopDelay: 500 }
  underPressure: {
    exposeStatusRoute: true,
    maxEventLoopDelay: 3000,
    maxEventLoopUtilization: 0.98,
    // Deployment-specific — size BOTH from your container memory limit
    // (e.g. ~80% of the cgroup limit). 1 GiB is a placeholder that sheds
    // too early on big instances and too late on small ones.
    maxHeapUsedBytes: 1024 * 1024 * 1024, // 1GB
    maxRssBytes: 1024 * 1024 * 1024, // 1GB
  },
};

/**
 * Try to detect if `pino-pretty` is installed (devDep). Returns the transport
 * config if available, or falls back to plain JSON logging. This prevents the
 * common "pino-pretty not found" crash in production when someone uses the
 * development preset by mistake (or via NODE_ENV-based preset selection).
 */
function devLoggerConfig(): CreateAppOptions["logger"] {
  try {
    // import.meta.resolve is sync in Node 20+ and doesn't load the module.
    // This works reliably in ESM (unlike eval("require") which breaks in ESM).
    if (typeof import.meta?.resolve === "function") {
      import.meta.resolve("pino-pretty");
      return {
        level: "debug",
        transport: {
          target: "pino-pretty",
          options: {
            colorize: true,
            translateTime: "SYS:HH:MM:ss",
            ignore: "pid,hostname",
          },
        },
      };
    }
  } catch {
    // pino-pretty not installed — fall through to JSON logging
  }
  // Fallback: plain JSON at debug level (no extra deps required)
  return { level: "debug" };
}

/**
 * Development preset - relaxed security, verbose logging
 */
export const developmentPreset: Partial<CreateAppOptions> = {
  logger: devLoggerConfig(),
  trustProxy: true,

  // Security - relaxed for development
  helmet: {
    contentSecurityPolicy: false, // Disable CSP in dev
  },

  // CORS - allow all origins in development
  cors: {
    origin: true, // Allow all origins (reflects request Origin for credentials)
    credentials: true,
    methods: ["GET", "POST", "PUT", "DELETE", "PATCH", "OPTIONS"],
    allowedHeaders: [
      "Content-Type",
      "Authorization",
      "Accept",
      "x-organization-id",
      "x-request-id",
    ],
  },

  // Rate limiting - disabled in dev (matches testing and edge presets).
  // Dev servers get rapid-fire requests from HMR, test runners, and
  // auth heartbeat endpoints (e.g. Better Auth's get-session) that share
  // the IP bucket with the rest of the app and trip limits unexpectedly.
  // Production must opt in to a concrete limit.
  rateLimit: false,

  // Note: Compression not included (use proxy/CDN instead)

  // Under pressure - disabled in dev (matches testing + edge presets).
  // Local workloads spike the event loop unpredictably (debuggers, bcrypt,
  // HMR, file-watcher rebuilds) and trip 503s that don't reflect real
  // production-readiness signals. Production must opt in to a concrete
  // shed-load configuration. To re-enable in dev, pass an explicit
  // `underPressure: { exposeStatusRoute: true, ... }` to `createApp`.
  underPressure: false,
};

/**
 * Testing preset - minimal setup, fast startup
 */
export const testingPreset: Partial<CreateAppOptions> = {
  logger: false, // Disable logging in tests
  trustProxy: false,

  // Security - disabled for tests
  helmet: false,
  cors: false,
  rateLimit: false,
  underPressure: false,

  // Arc plugins — disable process-global listeners to prevent
  // MaxListenersExceededWarning when tests create many app instances.
  arcPlugins: {
    gracefulShutdown: false, // Adds process.on('SIGTERM'|'SIGINT') — bad for multi-app tests
  },

  // Sensible plugins still enabled
  sensible: true,
  multipart: {
    limits: {
      fileSize: 1024 * 1024, // 1MB
      files: 5,
    },
  },
};

/**
 * Edge/Serverless preset — minimal cold-start overhead
 *
 * Strips non-essential plugins to reduce startup time. Designed for:
 * - Cloudflare Workers (requires `nodejs_compat` flag + `toFetchHandler()`)
 * - AWS Lambda via `@fastify/aws-lambda` or `toFetchHandler()`
 * - Vercel Serverless Functions (Node.js runtime)
 * - Google Cloud Functions (Node.js runtime)
 * - Any environment where the platform handles security, rate limiting, and health checks
 *
 * Use with `toFetchHandler()` from `@classytic/arc/factory` for edge runtimes:
 * ```typescript
 * import { createApp, toFetchHandler } from '@classytic/arc/factory';
 * const app = await createApp({ preset: 'edge' });
 * export default { fetch: toFetchHandler(app) };
 * ```
 *
 * **Edge runtime requirements:**
 * - Cloudflare Workers: enable `nodejs_compat` in wrangler.toml
 * - Vercel: use Node.js runtime (not Edge Runtime) or enable nodejs compat
 *
 * Arc uses `node:crypto` and `AsyncLocalStorage` — both supported by
 * modern edge runtimes with Node.js compat flags. No TCP server is needed
 * when using `toFetchHandler()` (routes through Fastify's `.inject()`).
 */
export const edgePreset: Partial<CreateAppOptions> = {
  logger: {
    level: "warn", // Minimal logging to reduce I/O overhead
  },
  trustProxy: true, // Always behind API Gateway / CDN
  // No timer fires on a suspended instance: schedule arms (outbox relays included) are not mounted;
  // a cron route drains instead. An explicit `role` wins.
  role: "api",

  // Security — handled by API Gateway / CDN layer
  helmet: false,
  cors: false,
  rateLimit: false,

  // Performance — not needed in serverless
  underPressure: false,

  // Utilities — minimal footprint
  sensible: true,
  multipart: false, // Use pre-signed URLs for file uploads
  rawBody: false, // Register per-route if needed for webhooks

  // Arc plugins — serverless runtime handles lifecycle
  arcPlugins: {
    requestId: false, // API Gateway provides request IDs
    health: false, // Lambda has its own health checks
    gracefulShutdown: false, // Runtime manages shutdown
    emitEvents: true, // Keep events for business logic
  },
};

/**
 * Get preset by name
 */
/**
 * Worker preset (2.23) — the headless process role. Flips the HTTP surface
 * off and enables the `mountRoutes: false` primitive; runtime tiers
 * (events, jobs, schedules, caching, audit, usage) stay AS CONFIGURED by
 * the host's options. Per the preset contract, explicit narrow settings
 * win — `arcPlugins: { metrics: true }` re-enables Prometheus on workers,
 * `auth: {...}` keeps auth. See wiki/factory.md § createWorker.
 */
export const workerPreset: Partial<CreateAppOptions> = {
  mountRoutes: false,
  auth: false,
  helmet: false,
  cors: false,
  rateLimit: false,
  underPressure: false,
  sensible: false,
  arcPlugins: {
    requestId: false,
    health: false,
    sse: false,
    metrics: false,
    gracefulShutdown: true,
  },
};

export function getPreset(
  name: "production" | "development" | "testing" | "edge" | "worker",
): Partial<CreateAppOptions> {
  switch (name) {
    case "worker":
      return workerPreset;
    case "production":
      return productionPreset;
    case "development":
      return developmentPreset;
    case "testing":
      return testingPreset;
    case "edge":
      return edgePreset;
    default:
      throw new Error(`Unknown preset: ${name}`);
  }
}
