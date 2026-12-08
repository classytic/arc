/**
 * Utils Module
 *
 * Common utilities for the Arc framework.
 */

export type {
  AnyAsyncFn,
  CircuitBreakerOptions,
  CircuitBreakerSharedState,
  CircuitBreakerStats,
} from "./circuitBreaker.js";
// Circuit Breaker
export {
  CircuitBreaker,
  CircuitBreakerError,
  CircuitBreakerRegistry,
  CircuitState,
  createCircuitBreaker,
  createCircuitBreakerRegistry,
} from "./circuitBreaker.js";
export type {
  CircuitBreakerRedisLike,
  RedisCircuitBreakerStateOptions,
} from "./circuitBreakerRedis.js";
export { RedisCircuitBreakerState } from "./circuitBreakerRedis.js";
// Compensating Transaction
export type {
  CompensationDefinition,
  CompensationError,
  CompensationHooks,
  CompensationResult,
  CompensationStep,
} from "./compensation.js";
export { defineCompensation, withCompensation } from "./compensation.js";
// Typed ErrorMapper helper — avoids `as unknown as ErrorMapper` at registration sites
export { defineErrorMapper } from "./defineErrorMapper.js";
// Typed route guard helper
export type { Guard, GuardConfig } from "./defineGuard.js";
export { defineGuard } from "./defineGuard.js";
export type { ErrorOptions } from "./errors.js";
// Errors
export {
  ArcError,
  ConflictError,
  createDomainError,
  createError,
  ForbiddenError,
  isArcError,
  NotFoundError,
  OrgAccessDeniedError,
  OrgRequiredError,
  RateLimitError,
  ServiceUnavailableError,
  UnauthorizedError,
  ValidationError,
} from "./errors.js";
// Filter dialects — retarget the parser's emitted operator vocabulary
export type { FilterDialect } from "./filter-dialect.js";
export { MONGO_DIALECT, NEUTRAL_DIALECT } from "./filter-dialect.js";
// Raw handler wrapper
export { handleRaw } from "./handleRaw.js";
export type { ArcHeaders } from "./headers.js";
// Headers — honest typing + duplicate-safe accessor for HTTP and MCP contexts
export { getHeader, requireSingleHeaderValue } from "./headers.js";
export type { ArcQueryParserOptions } from "./queryParser.js";
// Query Parser
export {
  ArcQueryParser,
  createQueryParser,
} from "./queryParser.js";
// Resumable SSE over a repo-core ChangeLogStore — replay, resync, revalidate, revoke
export type {
  ReplayCloseVerdict,
  ReplayHub,
  ReplayHubOptions,
  ReplayHubStats,
  ReplayHubTimers,
  ReplayReadScope,
  ReplaySubscription,
  RevokeTarget,
} from "./replayStream.js";
export { createReplayHub, lastEventIdOf } from "./replayStream.js";
export type { JsonSchema } from "./responseSchemas.js";
// Response Schemas
export {
  aggregateListResponse,
  bareListResponse,
  deleteResponse,
  errorContractSchema,
  getDefaultCrudSchemas,
  getListQueryParams,
  keysetListResponse,
  listResponse,
  offsetListResponse,
  paginationSchema,
  queryParams,
  responses,
} from "./responseSchemas.js";
export {
  declareRuntimeCapability,
  type RuntimeCapabilityDeclaration,
} from "./runtimeCapabilities.js";
export type { JsonSchemaTarget, SchemaIo, UnconvertibleMode } from "./schemaConverter.js";
// Schema Converter
export {
  convertOpenApiSchemas,
  convertRouteSchema,
  isJsonSchema,
  isZodSchema,
  toJsonSchema,
} from "./schemaConverter.js";
export type { ShutdownParticipant } from "./shutdown.js";
export {
  registerShutdownParticipant,
  runAdmittedWork,
} from "./shutdown.js";
// Minimal flat-equality matcher for `DataAdapter.matchesFilter` on custom/minimal repos
export { simpleEqualityMatcher } from "./simpleEqualityMatcher.js";
// One `fastify.sseStats()` gauge across every SSE surface (boot-time registration)
export type { SSEStats, SseConnectionGauge } from "./sseStats.js";
export { createSseConnectionGauge, registerSseStats } from "./sseStats.js";
export type { SseStream, SseStreamOptions } from "./sseStream.js";
// SSE transport primitive — hijack + CORS-merged headers, heartbeat, bounded backpressure (drain within a byte/time budget)
export {
  openSseStream,
  SSE_DEFAULT_DRAIN_TIMEOUT_MS,
  SSE_DEFAULT_MAX_BUFFERED_BYTES,
} from "./sseStream.js";
export type { StateMachine, TransitionConfig } from "./stateMachine.js";
// State Machine
export { createStateMachine } from "./stateMachine.js";
// Streaming helpers — UI message streams (Vercel AI SDK, OpenAI SDK) → Fastify
export type { PipeUIMessageStreamOptions } from "./streaming.js";
export {
  forwardedStreamHeaders,
  isReadableStream,
  pipeUIMessageStreamToReply,
  promoteStreamTokenToHeader,
  UI_MESSAGE_STREAM_HEADERS,
} from "./streaming.js";
export type { EventsDecorator } from "./typeGuards.js";
// Type Guards
export { hasEvents } from "./typeGuards.js";
// User-object helpers (moved from `/types` in v2.11.0)
export { getUserId, getUserRoles, normalizeRoles } from "./userHelpers.js";
// Fastify request → Web Request, for handlers written against the Fetch API
export {
  disconnectSignal,
  type ToWebRequestOptions,
  toWebRequest,
  webHeaders,
} from "./webRequest.js";
