/**
 * @classytic/arc — MCP Plugin (Level 1)
 *
 * Fastify plugin that auto-generates MCP tools from Arc resources.
 *
 * Serves MCP 2026-07-28 and the 2025 revisions on ONE endpoint, through the SDK's
 * `createMcpHandler` (its `legacy: 'stateless'` leg): the same tools, the same auth on
 * every request, a fresh server per request, no sessions. The SDK projects a result
 * to the caller's revision. GET and DELETE (2025 session verbs) answer 405.
 * Pinned in `tests/integrations/mcp/mcp-protocol-version.test.ts`.
 *
 * Auth is NOT enforced — the plugin respects whatever auth mode you choose:
 * - `auth: false` — no auth, anonymous access (dev/testing/stdio)
 * - `auth: betterAuthInstance` — OAuth 2.1 via Better Auth's mcp() plugin
 * - `auth: async (headers) => {...}` — custom function (API key, JWT, gateway, etc.)
 *
 * @example
 * ```typescript
 * await app.register(mcpPlugin, { resources, auth: false });
 *
 * // Multiple MCP endpoints scoped to different resource groups
 * await app.register(mcpPlugin, { resources: catalogResources, prefix: '/mcp/catalog' });
 * await app.register(mcpPlugin, { resources: orderResources, prefix: '/mcp/orders' });
 * ```
 */

import type {
  FastifyInstance,
  FastifyPluginAsync,
  FastifyReply,
  FastifyRequest,
  onRequestAsyncHookHandler,
} from "fastify";
import fp from "fastify-plugin";
import {
  createMemoryResourceRateLimiter,
  type ResourceRateLimiter,
  resolveResourceRateLimiter,
} from "../../permissions/resourceRateLimit.js";
import { clientAddress } from "../../scope/clientAddress.js";
import { declareRuntimeCapability } from "../../utils/runtimeCapabilities.js";
import { forwardedStreamHeaders } from "../../utils/streaming.js";
import {
  fromSdkAuthInfo,
  isBetterAuth,
  McpAuthCache,
  oauthChallengeHeader,
  registerOAuthDiscovery,
  resolveMcpAuth,
  toSdkAuthInfo,
} from "./authBridge.js";
import {
  type AuthRef,
  createMcpServer,
  type McpServerInstance,
  toSdkLogger,
} from "./createMcpServer.js";
import { resourceToTools } from "./resourceToTools.js";
import { registerSchemaResources, toolsListedFor } from "./schemaResources.js";
import type { McpExecutionWiring, McpPluginOptions, McpResourceConfig } from "./types.js";

type NodeModule = typeof import("@modelcontextprotocol/node");

/** Carries arc's client address from the Fastify request to the per-request server factory. */
const MCP_CLIENT_ADDRESS_HEADER = "x-arc-mcp-client-address";

/** The MCP revision arc prefers; the 2025 revisions are served beside it. */
export const MCP_PROTOCOL_VERSION = "2026-07-28";

// ============================================================================
// Fastify type augmentation
// ============================================================================

/**
 * Per-prefix MCP registration info. A single fastify instance can register
 * mcpPlugin multiple times under different prefixes (e.g. `/mcp/catalog`,
 * `/mcp/orders`). The decorator is a map keyed by prefix so multi-registration
 * setups can inspect any endpoint's tool list, not just the first one.
 */
export interface McpRegistration {
  toolNames: string[];
  resourceNames: string[];
}

export interface McpDecorator {
  /** Map of prefix → registration info. Iterate for all endpoints. */
  registrations: Map<string, McpRegistration>;
  /** Resource names of the FIRST registered prefix. */
  readonly resourceNames: string[];
  /** Look up a specific prefix */
  get(prefix: string): McpRegistration | undefined;
}

declare module "fastify" {
  interface FastifyInstance {
    mcp?: McpDecorator;
  }
}

// ============================================================================
// Plugin
// ============================================================================

const mcpPluginImpl: FastifyPluginAsync<McpPluginOptions> = async (fastify, options) => {
  // ── 1. Dynamic import guard ──
  // Emit separate diagnostics for SDK vs zod so install hints are actionable.
  let nodeSdk: NodeModule;
  try {
    nodeSdk = await import("@modelcontextprotocol/node");
  } catch {
    throw new Error(
      "@modelcontextprotocol/server and @modelcontextprotocol/node are required for MCP support. " +
        "Install them: npm install @modelcontextprotocol/server @modelcontextprotocol/node",
    );
  }
  try {
    await import("zod");
  } catch {
    throw new Error("zod is required for MCP tool schemas. Install it: npm install zod");
  }

  // ── 2. Filter resources — default-deny `expose`, or the default-allow `exclude`. ──
  const enabledResources = filterResourcesForMcp(options.resources, {
    expose: options.expose,
    exclude: options.exclude,
  });

  // ── 3. Generate tool definitions ──
  const wiring = createMcpExecutionWiring(fastify);
  if (enabledResources.some((resource) => resource.rateLimit)) {
    declareRuntimeCapability(fastify, {
      subsystem: "mcp.resource-rate-limit",
      durability: wiring.rateLimiter.durability,
      detail: "REST and MCP resource budgets require a shared rate-limit backend across replicas.",
    });
  }

  // ── 4. Per-resource tool config: the tools and the arc://schemas view read the same one ──
  const overrides = options.overrides ?? {};
  const toolConfigs: Record<string, McpResourceConfig> = {};
  for (const r of enabledResources) {
    const resOverrides = overrides[r.name] ?? {};
    toolConfigs[r.name] = {
      ...resOverrides,
      toolNamePrefix: resOverrides.toolNamePrefix ?? options.toolNamePrefix,
    };
  }
  const allTools = enabledResources.flatMap((r) =>
    resourceToTools(r, { wiring, ...toolConfigs[r.name] }),
  );
  if (options.extraTools) allTools.push(...options.extraTools);

  fastify.log.info(`mcpPlugin: ${allTools.length} tools from ${enabledResources.length} resources`);

  // ── 5. Server factory ──
  async function createServerInstance(authRef: AuthRef): Promise<McpServerInstance> {
    const server = await createMcpServer(
      {
        name: options.serverName ?? "arc-mcp",
        version: options.serverVersion ?? "1.0.0",
        instructions: options.instructions,
        tools: toolsListedFor(allTools, enabledResources, authRef.current),
        prompts: options.extraPrompts,
        logger: fastify.log,
        ...(options.openTelemetry ? { openTelemetry: true } : {}),
      },
      authRef,
    );
    registerSchemaResources(server, enabledResources, toolConfigs, authRef);
    return server;
  }

  // ── 6. OAuth discovery (Better Auth only) ──
  if (options.auth && isBetterAuth(options.auth)) {
    await registerOAuthDiscovery(fastify, options.auth);
  }

  // ── 7. MCP HTTP routes ──
  const prefix = options.prefix ?? "/mcp";

  // ── 7a. Loud warning when MCP is exposed with auth disabled ──
  //
  // `auth: false` is legitimate for stdio transports and local development,
  // but a real-world incident pattern is: dev sets `auth: false` to skip
  // OAuth setup, then exposes the same Fastify app through a public tunnel
  // (Cloudflare Tunnel, ngrok, Tailscale Funnel). The MCP endpoint becomes
  // a fully-anonymous remote CRUD surface across every resource registered
  // — provider keys, multi-tenant data, action endpoints, all reachable by
  // anyone who knows the URL. One unmissable WARN at every boot is cheap
  // insurance; the host can silence it via their logger if they really
  // intend the exposure (e.g. stdio mode, or `NODE_ENV=test`).
  if (options.auth === false) {
    const toolList = allTools
      .map((t) => t.name)
      .slice(0, 5)
      .join(", ");
    const more = allTools.length > 5 ? ` (+${allTools.length - 5} more)` : "";
    fastify.log.warn(
      `[arc/mcp] MCP server registered at "${prefix}" with auth DISABLED. ` +
        `Anyone who can reach this URL has full access to ${allTools.length} ` +
        `tools across ${enabledResources.length} resources: ${toolList}${more}. ` +
        "Pass `auth: betterAuthInstance` or `auth: async (headers) => ...` to gate access. " +
        "Safe only for stdio transports, local development, or explicitly-public read-only APIs.",
    );
  }

  // ── 7b. DNS-rebinding protection (Host / Origin) ──
  //
  // Closes the attack the MCP SDK ships this for: a page the developer visits
  // POSTs to `127.0.0.1:<port>`, and if an attacker-controlled DNS name resolves
  // to loopback the browser treats the reply as same-origin and can READ it —
  // every tool, from any website. A `Host` the server does not expect is the
  // signal, so checking it is what breaks the chain.
  //
  // Attached to the MCP routes themselves, never app-wide: `fp()` skips
  // encapsulation, so `fastify.addHook` here would give every route in the host
  // app MCP's Host policy, and telling the routes apart by `request.url` lets
  // `/%6dcp` through, which the router serves as `/mcp`.
  //
  // `${prefix}/health` is deliberately EXEMPT. It is the liveness surface, and
  // probes (k8s, load balancers) send a `Host` nobody can enumerate in advance —
  // guarding it turns DNS-rebinding protection into a restart loop. The prize in
  // this attack is the tool surface on POST, not liveness.
  //
  // Runs at `onRequest`, before auth, so a rebound request is refused before
  // any credential is resolved.
  //
  // The matching rules come from `@modelcontextprotocol/server` — port-agnostic,
  // IPv6-bracket aware, "absent Origin passes" for non-browser clients. Arc
  // supplies the policy (when to enforce, which hosts); the SDK supplies the
  // comparison. Reimplementing it here is how the two would drift.
  const rebindOption = options.dnsRebindingProtection;
  const rebindEnabled =
    rebindOption === undefined ? options.auth === false : rebindOption !== false;
  let hostGuard: onRequestAsyncHookHandler | undefined;
  if (rebindEnabled) {
    const { validateHostHeader, validateOriginHeader, localhostAllowedHostnames } = await import(
      "@modelcontextprotocol/server"
    );
    const cfg = rebindOption === undefined || rebindOption === false ? {} : rebindOption;
    const allowedHosts = cfg.allowedHosts ?? localhostAllowedHostnames();
    const allowedOrigins = cfg.allowedOrigins ?? allowedHosts;

    hostGuard = async (request, reply) => {
      const host = validateHostHeader(request.headers.host, allowedHosts);
      if (!host.ok) {
        // 403 with the JSON-RPC error envelope MCP clients parse, matching the
        // SDK's own rejection shape rather than arc's REST ErrorContract — the
        // caller here speaks JSON-RPC, not arc's HTTP contract.
        return reply
          .code(403)
          .send({ jsonrpc: "2.0", error: { code: -32000, message: host.message }, id: null });
      }
      const origin = validateOriginHeader(request.headers.origin, allowedOrigins);
      if (!origin.ok) {
        return reply
          .code(403)
          .send({ jsonrpc: "2.0", error: { code: -32000, message: origin.message }, id: null });
      }
    };
  }

  // ── Health endpoint — no MCP protocol needed ──
  //
  // Liveness stays unauthenticated (k8s probes carry no credentials), but
  // the ENUMERATION half (tool and resource counts, tool names) is withheld
  // from anonymous callers when auth is configured — it mapped the entire
  // tool surface to anyone who could reach the URL.
  fastify.get(`${prefix}/health`, async (request, reply) => {
    const liveness = { status: "ok", protocolVersion: MCP_PROTOCOL_VERSION };
    if (options.auth) {
      // A resolver that cannot answer leaves liveness up and the enumeration withheld.
      const authResult = await resolveMcpAuth(
        request.headers as Record<string, string | undefined>,
        options.auth,
      ).catch(() => null);
      if (!authResult) return reply.send(liveness);
    }
    return reply.send({
      ...liveness,
      tools: allTools.length,
      resources: enabledResources.length,
      toolNames: allTools.map((t) => t.name),
    });
  });

  const authCache =
    options.auth && options.authCacheTtlMs !== 0
      ? new McpAuthCache({ ttlMs: options.authCacheTtlMs })
      : undefined;
  await registerRoutes(fastify, prefix, options, createServerInstance, nodeSdk.toNodeHandler, {
    authCache,
    hostGuard,
  });

  // ── 8. Decorate ──
  // A single fastify instance can register mcpPlugin multiple times (e.g.
  // /mcp/catalog, /mcp/orders) — the decorator exposes all of them via
  // `registrations`, plus top-level getters for the first-registered endpoint.
  const registration: McpRegistration = {
    toolNames: allTools.map((t) => t.name),
    resourceNames: enabledResources.map((r) => r.name),
  };

  if (!fastify.hasDecorator("mcp")) {
    const registrations = new Map<string, McpRegistration>();
    registrations.set(prefix, registration);
    // Maps preserve insertion order, so the first entry is the first prefix.
    const first = (): McpRegistration | undefined => registrations.values().next().value;
    const decorator: McpDecorator = {
      registrations,
      get(p: string) {
        return registrations.get(p);
      },
      get resourceNames() {
        return first()?.resourceNames ?? [];
      },
    };
    fastify.decorate("mcp", decorator);
  } else {
    // Already decorated — add this prefix to the map.
    const existing = fastify.mcp;
    if (existing) {
      if (existing.registrations.has(prefix)) {
        throw new Error(`mcpPlugin: prefix "${prefix}" is already registered`);
      }
      existing.registrations.set(prefix, registration);
    }
  }
};

// ============================================================================
// Routes
// ============================================================================

async function registerRoutes(
  fastify: Parameters<FastifyPluginAsync>[0],
  prefix: string,
  options: McpPluginOptions,
  createServer: (authRef: AuthRef) => Promise<McpServerInstance>,
  toNodeHandler: NodeModule["toNodeHandler"],
  guards: {
    authCache: McpAuthCache | undefined;
    hostGuard: onRequestAsyncHookHandler | undefined;
  },
): Promise<void> {
  const { authCache, hostGuard } = guards;
  const routeOptions = hostGuard ? { onRequest: hostGuard } : {};
  const { createMcpHandler } = await import("@modelcontextprotocol/server");
  const onerror = (err: Error) => fastify.log.error({ err }, "mcpPlugin: MCP request failed");
  // A 2025 client (the SDK client's default handshake) is served by the same factory, statelessly.
  // The factory runs once per request; arc's identity reaches it through the
  // SDK's `authInfo` pass-through rather than a shared mutable ref.
  const createHandler = () =>
    createMcpHandler(
      ({ authInfo, requestInfo }) => {
        const clientAddress = requestInfo?.headers.get(MCP_CLIENT_ADDRESS_HEADER) ?? undefined;
        return createServer({
          current: fromSdkAuthInfo(authInfo),
          ...(clientAddress ? { clientAddress } : {}),
        });
      },
      { legacy: "stateless", onerror, logger: toSdkLogger(fastify.log) },
    );
  // A subscription stream never ends by itself, and Fastify waits for open connections before any
  // `onClose` hook, so it must end in `preClose`. The SDK's `close()` also aborts running calls;
  // on a handler of their own, subscriptions end there while the calls finish.
  // Test: tests/integrations/mcp/mcp-shutdown.test.ts.
  const calls = createHandler();
  const subscriptions = createHandler();
  const serveCall = toNodeHandler(calls, { onerror });
  const serveSubscription = toNodeHandler(subscriptions, { onerror });
  fastify.addHook("preClose", async () => subscriptions.close());
  fastify.addHook("onClose", async () => calls.close());

  fastify.post(prefix, routeOptions, async (request, reply) => {
    const headers = request.headers as Record<string, string | undefined>;
    const authResult = await resolveMcpAuth(headers, options.auth ?? false, authCache);
    if (!authResult && options.auth) return sendUnauthorized(fastify, options, request, reply);

    // Server-set from arc's client identity, replacing any client-sent value.
    request.raw.headers[MCP_CLIENT_ADDRESS_HEADER] = clientAddress(request);
    // `toNodeHandler` forwards `req.auth` as `authInfo` — the documented channel.
    const raw = authResult
      ? Object.assign(request.raw, { auth: toSdkAuthInfo(authResult, headers) })
      : request.raw;
    // The SDK writes to the raw response, past Fastify's own header step: without
    // these a browser client on an allowed origin cannot read the answer.
    for (const [name, value] of Object.entries(forwardedStreamHeaders(reply))) {
      reply.raw.setHeader(name, value);
    }
    const subscription = isSubscription(request.body);
    // Ends the connection with the stream: left idle on keep-alive it would hold a shutdown too.
    if (subscription && request.raw.httpVersionMajor < 2) {
      reply.raw.once("finish", () => request.raw.socket.end());
    }
    await (subscription ? serveSubscription : serveCall)(raw, reply.raw, request.body);
  });

  // Stateless on every revision: POST only.
  const methodNotAllowed = async (_request: FastifyRequest, reply: FastifyReply) =>
    reply
      .code(405)
      .header("allow", "POST")
      .send({
        jsonrpc: "2.0",
        error: {
          code: -32000,
          message: "Method not allowed: MCP is served statelessly, over POST only.",
        },
        id: null,
      });
  fastify.get(prefix, routeOptions, methodNotAllowed);
  fastify.delete(prefix, routeOptions, methodNotAllowed);
}

/** `subscriptions/listen`: the one MCP request whose answer is a stream that stays open. */
function isSubscription(body: unknown): boolean {
  return (body as { method?: unknown } | null | undefined)?.method === "subscriptions/listen";
}

/** 401 in the JSON-RPC envelope; Better Auth adds the RFC 9728 challenge. */
function sendUnauthorized(
  fastify: Parameters<FastifyPluginAsync>[0],
  options: McpPluginOptions,
  request: FastifyRequest,
  reply: FastifyReply,
) {
  fastify.log.warn({ msg: "mcpPlugin: auth failed", status: 401 });
  const challenge = oauthChallengeHeader(options.auth, request, options.authChallenge);
  if (challenge) reply.header("www-authenticate", challenge);
  return reply
    .code(401)
    .send({ jsonrpc: "2.0", error: { code: -32000, message: "Unauthorized" }, id: null });
}

// ============================================================================
// Execution wiring
// ============================================================================

/** The app-level services a generated tool runs with; `mcpPlugin` passes this same object. */
export interface McpAppExecutionWiring extends McpExecutionWiring {
  readonly rateLimiter: ResourceRateLimiter;
}

/**
 * The execution wiring HTTP routes get from Fastify decorators — hooks, events,
 * audit, idempotency store and the SHARED resource rate limiter — for a host that
 * builds tools itself (`resourceToTools(r, { wiring: createMcpExecutionWiring(app) })`).
 * Getters resolve at call time, so plugin order only matters for `_idempotencyKey`
 * advertising, which bakes at generation: register `idempotencyPlugin` first.
 */
export function createMcpExecutionWiring(fastify: FastifyInstance): McpAppExecutionWiring {
  const app = fastify as {
    arc?: { hooks?: unknown };
    events?: unknown;
    audit?: unknown;
    idempotency?: {
      store?: unknown;
      allowUnfencedCompletion?: boolean;
      ttlMs?: number;
      lockTimeoutMs?: number;
    };
  };
  const rateLimiter = resolveResourceRateLimiter(fastify) ?? createMemoryResourceRateLimiter();
  return {
    rateLimiter,
    get hooks() {
      return app.arc?.hooks;
    },
    get events() {
      return app.events;
    },
    get audit() {
      return app.audit;
    },
    get log() {
      return fastify.log;
    },
    get queryCache() {
      return fastify.queryCache;
    },
    get allowUnfencedCompletion() {
      return app.idempotency?.allowUnfencedCompletion;
    },
    get idempotencyTtlMs() {
      return app.idempotency?.ttlMs;
    },
    get idempotencyLockTimeoutMs() {
      return app.idempotency?.lockTimeoutMs;
    },
    get idempotencyStore() {
      return app.idempotency?.store;
    },
  };
}

// ============================================================================
// Resource filter (default-deny `expose` vs default-allow `exclude`)
// ============================================================================

interface ResourceFilterInputs {
  readonly expose?: readonly string[];
  readonly exclude?: readonly string[];
}

/**
 * Resolve `expose` / `exclude` into the filtered resource list `mcpPlugin`
 * should surface. Two mutually exclusive intents:
 *
 *  - `expose`: default-deny allowlist (preferred — new resources auto-deny).
 *  - `exclude`: default-allow opt-out (drift-prone — new resources auto-leak).
 *
 * Conflicting combinations throw with an actionable message so a host that
 * accidentally mixed paradigms fails at boot instead of silently leaking or
 * starving the LLM surface.
 *
 * **Local opt-out wins.** Any resource declared with
 * `defineResource({ mcp: false })` is dropped FIRST, before any of the
 * plugin-level allowlists/blocklists run. The opt-out is colocated with
 * the resource definition, so adding a new "never-expose" resource is
 * a single-file change instead of a host-wide blocklist update that
 * drifts as the codebase grows.
 *
 * Exported so `mcp/testing.ts` and external test harnesses can apply the
 * same precedence rules without duplicating them.
 */
export function filterResourcesForMcp<T extends { name: string; mcp?: boolean }>(
  resources: readonly T[],
  inputs: ResourceFilterInputs,
): T[] {
  const { expose, exclude } = inputs;

  if (expose && exclude) {
    throw new Error(
      "mcpPlugin: `expose` is default-deny (an allowlist) — `exclude` is redundant " +
        "alongside it. Use `expose` to name what to surface, OR `exclude` to drop " +
        "specific resources from the default-allow set. Not both.",
    );
  }

  // 1. Per-resource opt-out (`defineResource({ mcp: false })`) — authoritative.
  //    Filter these out first so the plugin-level lists only see eligible
  //    resources; an `expose` allowlist that names an opted-out
  //    resource still drops it. Treats `mcp: undefined` as "default allow".
  const eligible = resources.filter((r) => r.mcp !== false);

  // 2. Plugin-level selection over what remains.
  const allow = expose;
  if (allow) {
    const allowSet = new Set(allow);
    return eligible.filter((r) => allowSet.has(r.name));
  }

  const excludeSet = new Set(exclude ?? []);
  return eligible.filter((r) => !excludeSet.has(r.name));
}

// ============================================================================
// Export
// ============================================================================

export const mcpPlugin = fp(mcpPluginImpl, {
  name: "arc-mcp",
  fastify: "5.x",
});
