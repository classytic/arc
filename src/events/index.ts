/**
 * Events Module
 *
 * Domain event system with pluggable transports.
 *
 * @example
 * // Setup
 * import { eventPlugin, MemoryEventTransport } from '@classytic/arc/events';
 * await fastify.register(eventPlugin);
 *
 * // Publish events
 * await fastify.events.publish('order.created', { orderId: '123', total: 99.99 });
 *
 * // Subscribe to events
 * await fastify.events.subscribe('order.*', async (event) => {
 *   console.log('Order event:', event.type, event.payload);
 * });
 */

export type {
  CustomValidator,
  EventDefinitionInput,
  EventDefinitionOutput,
  EventRegistry,
  EventRegistryOptions,
  EventSchema,
  ValidationResult,
} from "./defineEvent.js";
// Typed event definitions & registry
export { createEventRegistry, defineEvent } from "./defineEvent.js";

// Cross-package event contract (`EventMeta`, `DomainEvent`, `EventHandler`,
// `EventLogger`, `EventTransport`, `DeadLetteredEvent`, `PublishManyResult`)
// + helpers (`createEvent`, `createChildEvent`, `matchEventPattern`) live in
// `@classytic/primitives/events`. Hosts import them from primitives DIRECTLY
// — arc's barrel does not re-export, so the canonical import path is the
// only path:
//
//   import type { EventMeta, DomainEvent } from '@classytic/primitives/events';
//   import { createEvent, createChildEvent } from '@classytic/primitives/events';
//
// arc still ships the in-memory transport implementation (the only piece
// with process-local state) — that stays in arc.
export { MemoryEventTransport, type MemoryEventTransportOptions } from "./EventTransport.js";
export { type EventPluginOptions, eventPlugin } from "./eventPlugin.js";
// Event type constants and helpers
export {
  ARC_LIFECYCLE_EVENTS,
  type ArcLifecycleEvent,
  CACHE_EVENTS,
  type CacheEvent,
  CRUD_EVENT_SUFFIXES,
  type CrudEventSuffix,
  crudEventType,
} from "./eventTypes.js";
/** Per-handler inbox: a redelivery re-runs only the handler that failed. */
export {
  EVENT_INBOX_OPERATION,
  type InboxHandler,
  type InboxHandlerContext,
  type InboxOptions,
  withInbox,
} from "./inbox.js";
export type { OutboxHealth, OutboxHealthStore } from "./outbox/health.js";
export { DEFAULT_RELAY_LAG_UNHEALTHY_MS, readOutboxHealth } from "./outbox/health.js";
// Transactional Outbox — arc ships the RUNTIME only. The outbox CONTRACT
// (`OutboxStore`, `OutboxWriteOptions` / claim / ack / fail option types,
// `OutboxFailurePolicy`, `OutboxOwnershipError`, `InvalidOutboxEventError`)
// is owned by `@classytic/primitives/outbox` (>=0.13) — import it from
// primitives directly, exactly like the event contract above:
//
//   import type { OutboxStore } from '@classytic/primitives/outbox';
//   import { OutboxOwnershipError } from '@classytic/primitives/outbox';
export type {
  EventOutboxOptions,
  ExponentialBackoffOptions,
  OutboxRelayErrorHandler,
  OutboxRelayErrorKind,
  RelayBatchOptions,
  RelayResult,
} from "./outbox.js";
export { EventOutbox, exponentialBackoff, MemoryOutboxStore } from "./outbox.js";
export type {
  OutboxDrainRequest,
  OutboxDrainResult,
  OutboxModuleExports,
  OutboxModuleOptions,
} from "./outbox-module.js";
/**
 * The outbox as a MODULE — the store becomes a `dependsOn` slot instead of a value the host
 * threads into every consumer by hand. Two hosts independently missed one consumer that way and
 * silently lost the revenue trigger; see the module docblock.
 */
export { createOutboxModule, OutboxRelayFailedError } from "./outbox-module.js";
export {
  DEFAULT_SIDE_EFFECT_ROLES,
  decidePlacement,
  deliveryOf,
  type EventDelivery,
  type EventHandlerPlacement,
  type EventHandlerPlacementOptions,
  type PlacementContext,
  type PlacementDecision,
  type PlacementRole,
} from "./placement.js";
// The operator surface over the outbox (health, dead-letter, replay) is NOT
// re-exported here: it is a composition root that imports `core` and `factory`,
// so exporting it from this layer-2 barrel would reopen a factory → events →
// factory cycle. Import it from `@classytic/arc/outbox-admin`.
/**
 * Repository → OutboxStore adapter. Exposed so consumers can build and
 * decorate the repo-backed store before passing it to {@link EventOutbox}
 * (metrics, tracing, multi-transport fan-out). Passing `{ repository }` to
 * the constructor remains the one-liner path for the common case.
 */
export type {
  RepositoryOutboxStore,
  RepositoryOutboxStoreOptions,
} from "./repository-outbox-adapter.js";
export { repositoryAsOutboxStore } from "./repository-outbox-adapter.js";
export type { RetryOptions } from "./retry.js";
// Retry & Dead Letter Queue (transport-agnostic)
export { createDeadLetterPublisher, withRetry } from "./retry.js";
export type {
  FastifyEventBus,
  PayloadOf,
  WrapWithBoundaryOptions,
  WrapWithSchemaOptions,
} from "./subscribe-helpers.js";
// Subscribe-side helpers — schema validation symmetry + error boundary
export {
  subscribeWithBoundary,
  subscribeWithSchema,
  wrapWithBoundary,
  wrapWithSchema,
} from "./subscribe-helpers.js";
export { withSubscriberId } from "./subscriberIdentity.js";
// Redis transports — use dedicated subpaths to avoid pulling ioredis:
//   import { RedisEventTransport } from '@classytic/arc/events/redis';
//   import { RedisStreamTransport } from '@classytic/arc/events/redis-stream';
export type { RedisEventTransportOptions, RedisLike } from "./transports/redis.js";
export type { RedisStreamLike, RedisStreamTransportOptions } from "./transports/redis-stream.js";
