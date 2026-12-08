/**
 * Route registration — the one place every arc router hands a route to Fastify: arc's request
 * validator, the idempotency-declaration fence, and duplicate-route diagnostics.
 */

import type { FastifyRequest, RouteOptions } from "fastify";
import {
  declaresIdempotencyFence,
  idempotencyConfigProblem,
} from "../../idempotency/requirement.js";
import {
  recordUnenforcedRateLimit,
  resolveResourceRateLimiter,
} from "../../permissions/resourceRateLimit.js";
import { clientAddress } from "../../scope/clientAddress.js";
import type { FastifyWithDecorators } from "../../types/index.js";
import type { RateLimitAlgorithm, RateLimitOutageMode } from "../../types/resource/rate-limit.js";
import { arcRouteValidatorCompiler } from "../routeValidator.js";
import { isReplayBoundary, isValidationGate } from "./chain.js";

type RateKeyGenerator = (req: FastifyRequest) => string | number | Promise<string | number>;
type RateAllowList = readonly string[] | ((req: FastifyRequest, key: string) => unknown);

const SUPPORTED_RATE_OPTIONS = [
  "max",
  "timeWindow",
  "keyGenerator",
  "groupId",
  "allowList",
  "onOutage",
  "algorithm",
  "burst",
];

/** `@fastify/rate-limit` per-route options arc's limiter honours; any other option refuses. */
function routeRateHostOptions(
  policy: Record<string, unknown>,
  where: string,
): {
  keyGenerator?: RateKeyGenerator;
  allowList?: RateAllowList;
  groupId?: string;
  onOutage?: RateLimitOutageMode;
  algorithm?: RateLimitAlgorithm;
  burst?: number;
} {
  const fail = (problem: string) => new Error(`[arc] ${where}: config.rateLimit.${problem}`);
  for (const [option, value] of Object.entries(policy))
    if (value !== undefined && !SUPPORTED_RATE_OPTIONS.includes(option))
      throw fail(
        `${option} is not supported on arc's resource limiter (supported: ${SUPPORTED_RATE_OPTIONS.join(", ")}). Remove it, or set it on the app-wide createApp({ rateLimit }).`,
      );
  const { keyGenerator, allowList, groupId, onOutage, algorithm, burst } = policy;
  if (algorithm !== undefined && algorithm !== "fixed" && algorithm !== "token-bucket")
    throw fail('algorithm must be "fixed" or "token-bucket".');
  if (
    burst !== undefined &&
    (typeof burst !== "number" || !Number.isSafeInteger(burst) || burst <= 0)
  )
    throw fail("burst must be a positive integer.");
  if (keyGenerator !== undefined && typeof keyGenerator !== "function")
    throw fail("keyGenerator must be a function of the request.");
  if (
    allowList !== undefined &&
    typeof allowList !== "function" &&
    !(Array.isArray(allowList) && allowList.every((key) => typeof key === "string"))
  )
    throw fail("allowList must be an array of keys or a function (req, key).");
  if (groupId !== undefined && (typeof groupId !== "string" || groupId.length === 0))
    throw fail("groupId must be a non-empty string.");
  if (
    onOutage !== undefined &&
    onOutage !== "memory" &&
    onOutage !== "deny" &&
    onOutage !== "allow"
  )
    throw fail('onOutage must be "memory", "deny" or "allow".');
  return {
    ...(keyGenerator ? { keyGenerator: keyGenerator as RateKeyGenerator } : {}),
    ...(allowList ? { allowList: allowList as RateAllowList } : {}),
    ...(groupId ? { groupId: groupId as string } : {}),
    ...(onOutage ? { onOutage: onOutage as RateLimitOutageMode } : {}),
    ...(algorithm ? { algorithm: algorithm as RateLimitAlgorithm } : {}),
    ...(burst !== undefined ? { burst: burst as number } : {}),
  };
}

/** One group, one limit: a shared budget cannot be counted against two maxima. */
const groupLimits = new WeakMap<object, Map<string, string>>();

/**
 * Register a route with friendly handling of `FST_ERR_DUPLICATED_ROUTE`.
 *
 * Boot-time `validateRouteCrudCollisions()` catches custom-route → auto-CRUD
 * overlaps before Fastify ever runs, but a few cases still slip through to
 * Fastify itself: two presets contributing the same `routes` entry, hosts
 * mounting two resources at the same prefix, custom routes that share a
 * URL with another plugin. Fastify's default message ("Method 'GET'
 * already declared for route '/'") gives no hint at the resource-shaped
 * fix — leave the op out of `crud` — so wrap it with one.
 */
export function tryRegisterRoute(
  fastify: FastifyWithDecorators,
  opts: RouteOptions,
  context: { resourceName: string; op?: string; rateLimitBucket?: string },
): void {
  const ratePolicy = opts.config?.rateLimit;
  if (
    ratePolicy &&
    typeof ratePolicy === "object" &&
    typeof ratePolicy.max === "number" &&
    typeof ratePolicy.timeWindow === "string"
  ) {
    const where = `${String(opts.method)} ${opts.url} on resource "${context.resourceName}"`;
    const host = routeRateHostOptions(ratePolicy as Record<string, unknown>, where);
    const limiter = resolveResourceRateLimiter(fastify);
    if (!limiter && !recordUnenforcedRateLimit(fastify, context.resourceName))
      throw new Error(
        `[arc] Resource "${context.resourceName}" declares rateLimit; register @fastify/rate-limit before mounting the resource, or disable rate limiting for the app (createApp({ rateLimit: false })).`,
      );
    if (!limiter) {
      opts = { ...opts, config: { ...opts.config, rateLimit: false } };
    } else {
      const policy = {
        max: ratePolicy.max,
        timeWindow: ratePolicy.timeWindow,
        bucket: context.rateLimitBucket,
        ...(host.groupId ? { groupId: host.groupId } : {}),
        ...(host.onOutage ? { onOutage: host.onOutage } : {}),
        ...(host.algorithm ? { algorithm: host.algorithm } : {}),
        ...(host.burst !== undefined ? { burst: host.burst } : {}),
      };
      // Builds the store child now, so an option the algorithm refuses fails boot, not a request.
      limiter.prepare?.(context.resourceName, policy);
      if (host.groupId) {
        const limits = groupLimits.get(limiter) ?? new Map<string, string>();
        groupLimits.set(limiter, limits);
        const declared = `${policy.max} per ${policy.timeWindow}${policy.burst !== undefined ? ` (burst ${policy.burst})` : ""}${policy.algorithm ? ` [${policy.algorithm}]` : ""}`;
        const prior = limits.get(host.groupId);
        if (prior !== undefined && prior !== declared)
          throw new Error(
            `[arc] ${where}: config.rateLimit.groupId "${host.groupId}" is declared with two different limits (${prior} and ${declared}); routes sharing a group must declare the same max and timeWindow.`,
          );
        limits.set(host.groupId, declared);
      }
      const { keyGenerator, allowList } = host;
      const handlers = Array.isArray(opts.preHandler)
        ? opts.preHandler
        : opts.preHandler
          ? [opts.preHandler]
          : [];
      const limit: import("fastify").preHandlerAsyncHookHandler = async (req, reply) => {
        // Same order as @fastify/rate-limit: the key (host's, else the address), then allowList.
        const key = keyGenerator ? String(await keyGenerator(req)) : undefined;
        if (allowList) {
          const candidate = key ?? clientAddress(req);
          const bypass =
            typeof allowList === "function"
              ? await allowList(req, candidate)
              : allowList.includes(candidate);
          if (bypass) return;
        }
        const decision = await limiter.consume(context.resourceName, policy, {
          scope: req.scope,
          ip: clientAddress(req),
          ...(key !== undefined ? { key } : {}),
        });
        for (const [header, value] of Object.entries(decision.headers)) reply.header(header, value);
        if (!decision.allowed) {
          await reply.code(429).send({
            code: "arc.rate_limited",
            message: "Too many calls to this resource — retry later.",
            status: 429,
          });
          return reply;
        }
      };
      const replayIndex = handlers.findIndex(isReplayBoundary);
      const at = replayIndex < 0 ? handlers.length : replayIndex;
      opts = {
        ...opts,
        config: { ...opts.config, rateLimit: false },
        preHandler: [...handlers.slice(0, at), limit, ...handlers.slice(at)],
      };
    }
  }
  const problem = idempotencyConfigProblem(opts.config);
  if (problem) {
    throw new Error(
      `[arc] ${String(opts.method)} ${opts.url} on resource "${context.resourceName}": config.idempotency: ${problem}.`,
    );
  }
  // A declared fence with no plugin to run it would accept the key and execute every retry.
  // (A REGISTERED plugin checks its own routes — disabled or middleware-less — at `onRoute`.)
  if (declaresIdempotencyFence(opts.config) && !fastify.hasDecorator("idempotency")) {
    throw new Error(
      `[arc] ${String(opts.method)} ${opts.url} on resource "${context.resourceName}" declares ` +
        "config.idempotency.required, but idempotencyPlugin is not registered — register it " +
        "(enabled) before the resources, or drop the declaration.",
    );
  }
  // A parked validation error with no gate to rethrow it hands invalid input to the handler.
  if (opts.attachValidation === true) {
    const preHandlers = Array.isArray(opts.preHandler) ? opts.preHandler : [opts.preHandler];
    if (!preHandlers.some(isValidationGate)) {
      throw new Error(
        `[arc] ${String(opts.method)} ${opts.url} on resource "${context.resourceName}" sets ` +
          "attachValidation without arc's validation gate — build its hooks with buildRouteHooks.",
      );
    }
  }
  const validatorCompiler = opts.validatorCompiler ?? arcRouteValidatorCompiler(fastify);
  try {
    fastify.route(validatorCompiler ? { ...opts, validatorCompiler } : opts);
  } catch (err) {
    const fastifyErr = err as { code?: string; message?: string };
    if (fastifyErr?.code !== "FST_ERR_DUPLICATED_ROUTE") throw err;

    const method = (opts as { method: string }).method;
    const url = (opts as { url: string }).url;
    const opHint = context.op ? ` (op: ${context.op})` : "";
    const fixHint =
      context.op && ["list", "get", "create", "update", "delete"].includes(context.op)
        ? ` Suppress the auto-CRUD route by leaving '${context.op}' out of the \`crud\` allow-list.`
        : " If a custom route in `routes:` collides with auto-CRUD, leave the matching op" +
          " out of the `crud` allow-list (`crud: { list: true, get: true, ... }`) in" +
          " `defineResource()` to suppress the auto-CRUD route.";

    const enhanced = new Error(
      `[arc] Duplicate route ${method} ${url} on resource "${context.resourceName}"${opHint}.${fixHint}` +
        ` Original: ${fastifyErr.message ?? "FST_ERR_DUPLICATED_ROUTE"}`,
    );
    (enhanced as { code?: string }).code = "FST_ERR_DUPLICATED_ROUTE";
    (enhanced as { cause?: unknown }).cause = err;
    throw enhanced;
  }
}
