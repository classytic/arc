/**
 * Outbox operator surface — health, dead-letter inspection, replay.
 *
 * The outbox relays domain events (an order's payment → a ledger entry, a stock
 * move → a storefront sync) with retry and a dead-letter queue. Without a
 * surface, a dead-lettered event is invisible until someone notices the books
 * do not reconcile — the relay is working correctly and the event is simply
 * gone. This module makes that state operable:
 *
 *   GET  {prefix}/health                  → pending, dead-letter, relay lag
 *   GET  {prefix}/dead-letter?limit=100   → the stuck events and their errors
 *   POST {prefix}/dead-letter/:id/replay  → requeue one, then drain
 *   POST {prefix}/dead-letter/:id/discard → close one without delivering it; body `{ reason }`
 *   GET|POST {prefix}/drain               → scheduled relay (cron); 503 while events are left
 *
 * ## Why this lives in arc
 *
 * Every read it performs is on `OutboxStore`, and the relay comes from the
 * outbox module's own exports. Nothing here knows what a domain is, so any arc
 * app with an outbox wants exactly this. Kept in an app it would be rebuilt per
 * deployment, each slightly differently, with no test that notices.
 *
 * Storage-agnostic by construction: the store is a PORT. There is no query, no
 * driver and no collection name in this file — Mongo, Postgres and the in-memory
 * store are all served by the same code.
 *
 * ## The store type is narrowed on purpose
 *
 * `OutboxStore` declares these methods OPTIONAL so a minimal store can
 * implement the floor and no more. An admin surface cannot be built on `?.`:
 * `store.requeue?.(id)` evaluates to `undefined` when the method is absent, so
 * the route would answer 200 with a replay that never happened, and
 * `getDeadLettered?.()` would render an empty list — "nothing is stuck" — for a
 * store that merely cannot answer the question. Absence of an answer is not a
 * negative answer, so `OutboxAdminStore` requires them and a store lacking
 * them fails to compile instead.
 */

import { timingSafeEqual } from "node:crypto";
import type { DeadLetteredEvent } from "@classytic/primitives/events";
import type { OutboxStore } from "@classytic/primitives/outbox";
import type { FastifyReply, FastifyRequest } from "fastify";
import { defineResource } from "../core/defineResource.js";
import { DEFAULT_RELAY_LAG_UNHEALTHY_MS, readOutboxHealth } from "../events/outbox/health.js";
import type { OutboxModuleExports } from "../events/outbox-module.js";
import { defineModule, getModuleExports } from "../factory/module/index.js";
import type { ArcModule, ModuleName } from "../factory/module/types.js";
import { allowPublic } from "../permissions/core.js";
import type { PermissionCheck } from "../permissions/types.js";
import type { UserLike } from "../types/base.js";
import { bootError } from "../utils/bootError.js";
import { NotFoundError, ValidationError } from "../utils/errors.js";
import { getUserId } from "../utils/userHelpers.js";

/** Longest discard reason accepted; a reason is a sentence, not a document. */
const MAX_DISCARD_REASON = 500;

/** The discard body: exactly `{ reason }`, a non-empty string. Anything else is refused. */
function discardReasonOf(body: unknown): string {
  const keys = body !== null && typeof body === "object" ? Object.keys(body) : null;
  const reason = keys ? (body as { reason?: unknown }).reason : undefined;
  if (!keys || keys.some((k) => k !== "reason") || typeof reason !== "string" || !reason.trim()) {
    throw new ValidationError("a discard needs a body of exactly { reason: string }");
  }
  if (reason.length > MAX_DISCARD_REASON) {
    throw new ValidationError(`reason is longer than ${MAX_DISCARD_REASON} characters`);
  }
  return reason.trim();
}

/**
 * A store that can answer an operator's questions.
 *
 * Only the methods this surface calls are required — `fail` and `purge` belong to the relay
 * and retention, not here.
 */
export type OutboxAdminStore = OutboxStore &
  Required<
    Pick<
      OutboxStore,
      "getDeadLettered" | "requeue" | "discard" | "countByStatus" | "oldestPendingAgeMs"
    >
  >;

export interface OutboxAdminPermissions {
  /**
   * Reading health and the dead-letter list.
   *
   * MUST be platform-only — see `allowUnverifiedOperatorPermission`.
   */
  view: PermissionCheck;
  /**
   * Replaying or discarding a dead-lettered event. Defaults to `view` when omitted — but
   * replay RE-DELIVERS an event that already failed five times and discard closes it for
   * good, so a deployment that separates read access from operational action should gate
   * it distinctly. Also platform-only.
   */
  replay?: PermissionCheck;
}

export interface OutboxAdminModuleDeps {
  store: OutboxAdminStore;
  permissions: OutboxAdminPermissions;
  /** Route prefix. Default `/admin/outbox`. */
  prefix?: string;
  /** Module name. Default `outbox-admin`. */
  moduleName?: string;
  /**
   * Name the outbox module was composed under, used to resolve the relay and
   * declared as a `dependsOn` edge. Default `outbox`.
   */
  outboxModuleName?: ModuleName;
  /** Resource names this module supersedes. */
  owns?: readonly string[];
  /** Cap on `?limit`. Default 500 — a dead-letter list is for triage, not export. */
  maxDeadLetterLimit?: number;
  /**
   * Accept gates arc cannot prove are platform-only.
   *
   * By default both gates must carry `_platformOnly` (i.e. come from
   * `requirePlatformRole`), and boot FAILS otherwise. The reason is the same
   * one that hardened `integrations/jobs` in 2.31: these routes are global by
   * construction. `getDeadLettered(limit)` takes no filter and an outbox row
   * carries no tenant identity, so there is nothing to scope by. A gate that
   * grants per organization therefore READS as scoped while serving everyone —
   * `requireOrgRole('manager')` would let org A's manager read org B's failed
   * events. Neither returns a policy, so no per-request check can tell a real
   * operator gate from an org one.
   *
   * Set this only for a custom check you have verified consults platform
   * identity alone.
   */
  allowUnverifiedOperatorPermission?: boolean;
  /**
   * Include each dead-lettered event's domain PAYLOAD in the listing.
   * Default `false`.
   *
   * The payload is the original event body — in an ERP that is order totals,
   * customer records and payment references. Triage needs the id, the event
   * name, the attempt count and why it failed; it does not need the contents.
   * Opt in only where the surface is genuinely platform-operator-only and you
   * accept that the response carries business data.
   */
  exposePayload?: boolean;
  /**
   * Include the failure STACK TRACE alongside the error message.
   * Default `false` — a stack names internal paths and framework versions.
   */
  exposeStack?: boolean;
  /**
   * Pending-event age (ms) past which the outbox reports unhealthy even with an
   * empty dead-letter queue. Default 5 minutes.
   */
  relayLagUnhealthyMs?: number;
  /**
   * Require an idempotency key on replay and discard (`config.idempotency.required`). Default
   * `false`. Needs `idempotencyPlugin`; a host whose every decision verb is keyed sets it.
   */
  requireIdempotencyKey?: boolean;
  /** Mount `{prefix}/drain` for a scheduler. Needs a non-empty `secret` or a `verify` function. */
  drain?: OutboxDrainRouteOptions;
}

/**
 * The scheduled drain (Vercel Cron, Cloud Scheduler): a serverless deployment runs `role: 'api'`, so
 * no timer relays its outbox. The route is outside the operator gate, so it needs its own proof.
 */
export interface OutboxDrainRouteOptions {
  /** Shared secret sent as `Authorization: Bearer <secret>` (Vercel Cron sends `CRON_SECRET`). */
  secret?: string;
  /** Custom proof instead of, or besides, the secret (a Cloud Scheduler OIDC token check). */
  verify?: (request: FastifyRequest) => boolean | Promise<boolean>;
  /** Deadline for the drain. Default 25 000 ms, under a typical function timeout. */
  timeoutMs?: number;
  /** Pass cap for the drain. Default: the outbox module's own. */
  maxPasses?: number;
}

/** Constant-time Bearer compare; a missing or malformed header is a mismatch. */
function bearerMatches(header: unknown, secret: string): boolean {
  if (typeof header !== "string" || !header.startsWith("Bearer ")) return false;
  const given = Buffer.from(header.slice(7));
  const expected = Buffer.from(secret);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/** What a dead-lettered event looks like on the wire, once redacted. */
interface RedactedDeadLetteredEvent {
  event: { type: string; meta: unknown; payload?: unknown };
  error: { message: string; code?: string; stack?: string };
  attempts: number;
  firstFailedAt: Date;
  lastFailedAt: Date;
  handlerName?: string;
}

/**
 * Strip the domain payload and the stack unless explicitly opted in.
 *
 * Triage is answered by WHICH event failed, HOW MANY times, WHEN and WHY. The
 * payload answers none of those and carries the business record; the stack
 * names internal paths. Both are off by default, on the same reasoning that
 * made `exposeResult` / `exposeFailureReason` opt-in for jobs.
 */
function redactDeadLettered(
  e: DeadLetteredEvent,
  opts: Pick<OutboxAdminModuleDeps, "exposePayload" | "exposeStack">,
): RedactedDeadLetteredEvent {
  return {
    event: {
      type: e.event.type,
      meta: e.event.meta,
      ...(opts.exposePayload ? { payload: e.event.payload } : {}),
    },
    error: {
      message: e.error.message,
      ...(e.error.code !== undefined ? { code: e.error.code } : {}),
      ...(opts.exposeStack && e.error.stack !== undefined ? { stack: e.error.stack } : {}),
    },
    attempts: e.attempts,
    firstFailedAt: e.firstFailedAt,
    lastFailedAt: e.lastFailedAt,
    ...(e.handlerName !== undefined ? { handlerName: e.handlerName } : {}),
  };
}

export function createOutboxAdminModule(deps: OutboxAdminModuleDeps): ArcModule<void> {
  const moduleName = deps.moduleName ?? "outbox-admin";
  const outboxModuleName = deps.outboxModuleName ?? "outbox";
  const maxLimit = deps.maxDeadLetterLimit ?? 500;
  const view = deps.permissions.view;
  const replay = deps.permissions.replay ?? deps.permissions.view;
  const lagUnhealthyMs = deps.relayLagUnhealthyMs ?? DEFAULT_RELAY_LAG_UNHEALTHY_MS;
  const keyed = deps.requireIdempotencyKey ? { config: { idempotency: { required: true } } } : {};

  // Boot-time, not request-time: a misconfigured operator surface should never
  // reach its first request. `_platformOnly` is unprovable from outside the
  // check — both `requireOrgRole('manager')` and a default `requireRoles([...])`
  // return a bare allow with no policy — so arc requires the gate to declare it.
  if (!deps.allowUnverifiedOperatorPermission) {
    for (const [label, gate] of [
      ["view", view],
      ["replay", replay],
    ] as const) {
      if (!gate._platformOnly) {
        throw new Error(
          `[arc/outbox-admin] permissions.${label} must be platform-only. These routes are ` +
            "global (an outbox row carries no tenant identity and getDeadLettered takes no " +
            "filter), so an org-role gate would let a member of one organization read " +
            "another's failed events and their payloads. Use requirePlatformRole('platform-ops') " +
            "— or requireRoles([...], { includeOrgRoles: false }) with " +
            "allowUnverifiedOperatorPermission: true if you have verified the check yourself.",
        );
      }
    }
  }

  const drain = deps.drain;
  if (drain && !drain.secret && !drain.verify) {
    throw bootError({
      code: "outbox-drain-unguarded",
      message:
        "[arc/outbox-admin] drain: the route needs a non-empty secret (CRON_SECRET) or a verify function.",
      fix: "Set drain.secret or drain.verify; an unset env var must not mount an open drain.",
    });
  }
  const drainTimeoutMs = drain?.timeoutMs ?? 25_000;
  const drainHandler = async (req: FastifyRequest, reply: FastifyReply) => {
    const proven =
      (drain?.secret ? bearerMatches(req.headers.authorization, drain.secret) : false) ||
      (drain?.verify ? await drain.verify(req) : false);
    if (!proven) {
      return reply
        .code(401)
        .send({ code: "arc.unauthorized", message: "drain refused", status: 401 });
    }
    const outbox = getModuleExports<OutboxModuleExports>(req.server as never, outboxModuleName);
    const drained = await outbox.drain({
      signal: AbortSignal.timeout(drainTimeoutMs),
      ...(drain?.maxPasses !== undefined ? { maxPasses: drain.maxPasses } : {}),
    });
    const health = await readOutboxHealth(deps.store, lagUnhealthyMs);
    const left = health.pending > 0 || health.deadLetter > 0;
    if (left) {
      req.log.warn(
        { marker: "OUTBOX_DRAIN_INCOMPLETE", drained, health },
        "outbox drain finished with events left",
      );
    }
    return reply.code(left ? 503 : 200).send({ drained, health });
  };
  const drainRoutes = drain
    ? (["GET", "POST"] as const).map((method) => ({
        method,
        path: "/drain",
        summary: "Relay the outbox now, for a scheduler; 503 while events are left",
        // The scheduler is not a user: the secret or verify function is the gate.
        permissions: allowPublic(),
        rawHandler: drainHandler,
      }))
    : [];

  const resource = defineResource({
    name: moduleName,
    displayName: "Outbox Admin",
    tag: "Operations",
    prefix: deps.prefix ?? "/admin/outbox",
    // Operations API over an injected port — no model, no persistence of its own.
    customRoutesOnly: true,
    routes: [
      {
        method: "GET",
        path: "/health",
        capability: "health",
        summary: "Outbox health — pending, dead-letter and relay lag",
        permissions: view,
        rawHandler: async (_req: FastifyRequest, reply: FastifyReply) =>
          reply.send(await readOutboxHealth(deps.store, lagUnhealthyMs)),
      },
      {
        method: "GET",
        path: "/dead-letter",
        capability: "dead-letter",
        summary: "List dead-lettered events with their errors",
        permissions: view,
        rawHandler: async (req: FastifyRequest, reply: FastifyReply) => {
          const raw = (req.query as { limit?: string } | undefined)?.limit;
          const parsed = Number(raw ?? 100);
          const limit = Math.min(Math.max(Number.isFinite(parsed) ? parsed : 100, 1), maxLimit);
          const events = await deps.store.getDeadLettered(limit);
          return reply.send({
            count: events.length,
            limit,
            events: events.map((e) => redactDeadLettered(e, deps)),
          });
        },
      },
      {
        method: "POST",
        path: "/dead-letter/:id/replay",
        capability: "replay",
        summary: "Requeue a dead-lettered event and drain the relay",
        permissions: replay,
        ...keyed,
        rawHandler: async (req: FastifyRequest, reply: FastifyReply) => {
          const eventId = (req.params as { id?: string } | undefined)?.id;
          if (!eventId) throw new ValidationError("event id is required");

          const requeued = await deps.store.requeue(eventId);
          // `requeue` returns false for an unknown id AND for one that is no
          // longer dead-lettered. Both mean "there was nothing to replay", and
          // reporting success would tell an operator the event is on its way.
          if (!requeued) {
            throw new NotFoundError(
              `Dead-lettered event "${eventId}" — not found, or not currently dead-lettered`,
            );
          }

          // Drain on demand so the operator sees the outcome now rather than at
          // the next relay tick. This delivers the whole pending batch, not just
          // this event — the relay has no single-event mode, and draining more
          // than was asked for is the harmless direction.
          const { relay } = getModuleExports<OutboxModuleExports>(
            req.server as never,
            outboxModuleName,
          );
          const relayDelivered = (await relay.relayBatch()).relayed;
          // `relayDelivered` counts the whole drained batch, not just this
          // event — say so on the wire. An operator authorised to replay ONE id
          // has, by pressing this, also triggered delivery of everything else
          // pending, and a bare number invites reading it as "my event went out
          // N times".
          return reply.send({
            eventId,
            requeued: true,
            relayDelivered,
            note: "relayDelivered counts the entire drained batch, not this event alone",
          });
        },
      },
      {
        method: "POST",
        path: "/dead-letter/:id/discard",
        capability: "discard",
        summary: "Close a dead-lettered event without delivering it, with a reason",
        permissions: replay,
        ...keyed,
        rawHandler: async (req: FastifyRequest, reply: FastifyReply) => {
          const eventId = (req.params as { id?: string } | undefined)?.id;
          if (!eventId) throw new ValidationError("event id is required");
          const reason = discardReasonOf(req.body);
          const actorId = getUserId((req as { user?: UserLike | null }).user);
          const event = await deps.store.discard(eventId, {
            reason,
            ...(actorId !== undefined ? { actorId } : {}),
          });
          if (!event) {
            throw new NotFoundError(
              `Dead-lettered event "${eventId}" — not found, or not currently dead-lettered`,
            );
          }
          req.log.warn(
            {
              marker: "OUTBOX_DEAD_LETTER_DISCARDED",
              eventId,
              eventType: event.type,
              reason,
              ...(actorId !== undefined ? { actorId } : {}),
            },
            `dead-lettered ${event.type} discarded by an operator`,
          );
          return reply.send({ eventId, discarded: true });
        },
      },
      ...drainRoutes,
    ],
  });

  return defineModule<void>({
    name: moduleName,
    // A hard edge, not a comment: the replay route resolves the relay from this
    // module, so arc rejects a composition that never registered it rather than
    // failing at the first replay an operator attempts.
    dependsOn: [outboxModuleName],
    ...(deps.owns ? { owns: [...deps.owns] } : {}),
    resources: () => [resource],
  });
}
