/**
 * JSON Schema definitions for arc API responses.
 *
 * Wire shape (post-2.12): no envelope. HTTP status discriminates success
 * vs error. Success-path schemas describe the data shape directly; the
 * error path uses the canonical `ErrorContract` JSON Schema imported
 * from `@classytic/repo-core/errors` — single source of truth shared
 * with every other consumer in the org.
 */

import { errorContractSchema } from "@classytic/repo-core/errors";
import type { AnyRecord } from "../types/index.js";

// ============================================================================
// Canonical error schema — re-exported from repo-core
// ============================================================================
//
// Owned by `@classytic/repo-core/errors` (the canonical home for the
// `ErrorContract` + `ErrorDetail` interfaces and their runtime JSON-Schema
// spec). Arc re-exports `errorContractSchema` so hosts can import it from
// `@classytic/arc/utils` alongside the rest of the response-schema helpers.
// `errorDetailSchema` is NOT re-exported (removed 2.43) — import it from
// `@classytic/repo-core/errors`.

export { errorContractSchema };

// ============================================================================
// Schema Types
// ============================================================================

export interface JsonSchema {
  /**
   * Optional because JSON Schema allows top-level combinator-only schemas
   * (`{ oneOf: [...] }`, `{ anyOf: [...] }`, `{ allOf: [...] }`) — hosts
   * may pass such schemas anywhere a `JsonSchema` is accepted.
   */
  type?: string | string[];
  properties?: Record<string, JsonSchema | AnyRecord>;
  required?: string[];
  items?: JsonSchema | AnyRecord;
  additionalProperties?: boolean | JsonSchema;
  description?: string;
  example?: unknown;
  oneOf?: JsonSchema[];
  anyOf?: JsonSchema[];
  allOf?: JsonSchema[];
  [key: string]: unknown;
}

/**
 * Pagination schema - matches MongoKit/Arc runtime format
 *
 * Runtime format (flat fields):
 * { page, limit, total, pages, hasNext, hasPrev }
 */
export const paginationSchema: JsonSchema = {
  type: "object",
  properties: {
    page: { type: "integer", example: 1 },
    limit: { type: "integer", example: 20 },
    total: { type: "integer", example: 100 },
    pages: { type: "integer", example: 5 },
    hasNext: { type: "boolean", example: true },
    hasPrev: { type: "boolean", example: false },
  },
  required: ["page", "limit", "total", "pages", "hasNext", "hasPrev"],
};

// ============================================================================
// Schema Builders
// ============================================================================
//
// Single-doc responses (`get` / `create` / `update`) DON'T have a builder
// — the doc IS the response (no envelope; HTTP status discriminates).
// Pass your doc schema directly to Fastify's `response: { 200: schema }`
// slot. If you need Fastify to accept extra fields, set
// `additionalProperties: true` on your schema. Pre-2.13 `wrapResponse` /
// `itemResponse` / `mutationResponse` were three names for one trivial
// `{ ...schema, additionalProperties: true }` spread; deleted in the
// post-2.13 cleanup.

/**
 * List response schema — accepts every wire shape `toCanonicalList` can
 * emit. Hosts who know their endpoint only ever produces one variant can
 * pin to a narrower helper (sharper OpenAPI docs, same serializer speed):
 *   - `offsetListResponse(item)` — `{ method: 'offset', data, page, limit, total, pages, hasNext, hasPrev }`
 *   - `keysetListResponse(item)` — `{ method: 'keyset', data, limit, hasMore, next: string|null }`
 *   - `aggregateListResponse(item)` — `{ method: 'aggregate', ...offset fields }`
 *   - `bareListResponse(item)` — `{ data }`
 *
 * SHAPE: one merged permissive object, NOT a `oneOf` union (2.22). The
 * pre-2.22 union was semantically identical on the wire — every variant is
 * `additionalProperties: true` and the property definitions never conflict
 * (`next` only exists on keyset, the offset counters only on offset/
 * aggregate; fast-json-stringify skips undefined optionals) — but
 * fast-json-stringify implements top-level `oneOf` by running full AJV
 * validation PER RESPONSE to pick the branch, on the hottest route of
 * every arc app. The merge keeps the exact bytes (pinned by
 * `tests/utils/list-response-serialization.test.ts`) and drops the
 * per-response branch validation. The list route also serves count, exists
 * and distinct dispatch verbs, so no field is common to every valid shape.
 */
export function listResponse(itemSchema: JsonSchema): JsonSchema {
  return {
    type: "object",
    properties: {
      method: {
        type: "string",
        description:
          "Pagination method discriminant — 'offset' | 'keyset' | 'aggregate'; absent on bare lists.",
        example: "offset",
      },
      data: { type: "array", items: itemSchema },
      count: { type: "integer", minimum: 0 },
      exists: { type: "boolean" },
      values: { type: "array", items: {} },
      // offset / aggregate counters
      page: { type: "integer", example: 1 },
      limit: { type: "integer", example: 20 },
      total: { type: "integer", example: 100 },
      pages: { type: "integer", example: 5 },
      hasNext: { type: "boolean", example: false },
      hasPrev: { type: "boolean", example: false },
      // keyset cursor fields
      hasMore: { type: "boolean" },
      next: { type: ["string", "null"], description: "Cursor token for the next page, or null." },
      prev: {
        type: ["string", "null"],
        description: "Cursor token for the previous page, or null.",
      },
      end: { type: ["string", "null"], description: "Cursor at the page's last row." },
      // offset count provenance
      totalIsEstimate: { type: "boolean" },
      countedAt: { type: ["string", "null"], format: "date-time" },
    },
    additionalProperties: true,
  };
}

/** Offset variant — `{ method: 'offset', data, page, limit, total, pages, hasNext, hasPrev }`. */
export function offsetListResponse(itemSchema: JsonSchema): JsonSchema {
  return {
    type: "object",
    properties: {
      method: { type: "string", const: "offset", example: "offset" },
      data: { type: "array", items: itemSchema },
      page: { type: "integer", example: 1 },
      limit: { type: "integer", example: 20 },
      total: { type: "integer", example: 100 },
      pages: { type: "integer", example: 5 },
      hasNext: { type: "boolean", example: false },
      hasPrev: { type: "boolean", example: false },
      totalIsEstimate: { type: "boolean", example: false },
      countedAt: { type: ["string", "null"], format: "date-time" },
    },
    required: ["method", "data", "page", "limit", "total", "pages", "hasNext", "hasPrev"],
    additionalProperties: true,
  };
}

/** Keyset variant — `{ method: 'keyset', data, limit, hasMore, next: string | null }`. */
export function keysetListResponse(itemSchema: JsonSchema): JsonSchema {
  return {
    type: "object",
    properties: {
      method: { type: "string", const: "keyset", example: "keyset" },
      data: { type: "array", items: itemSchema },
      limit: { type: "integer", example: 20 },
      hasMore: { type: "boolean", example: true },
      next: { type: ["string", "null"], description: "Cursor token for the next page, or null." },
      prev: {
        type: ["string", "null"],
        description: "Cursor token for the previous page, or null.",
      },
      hasPrev: { type: "boolean" },
      end: { type: ["string", "null"], description: "Cursor at the page's last row." },
    },
    required: ["method", "data", "limit", "hasMore", "next"],
    additionalProperties: true,
  };
}

/** Aggregate variant — same shape as offset, discriminated by `method: 'aggregate'`. */
export function aggregateListResponse(itemSchema: JsonSchema): JsonSchema {
  return {
    type: "object",
    properties: {
      method: { type: "string", const: "aggregate", example: "aggregate" },
      data: { type: "array", items: itemSchema },
      page: { type: "integer" },
      limit: { type: "integer" },
      total: { type: "integer" },
      pages: { type: "integer" },
      hasNext: { type: "boolean" },
      hasPrev: { type: "boolean" },
    },
    required: ["method", "data", "page", "limit", "total", "pages", "hasNext", "hasPrev"],
    additionalProperties: true,
  };
}

/** Bare variant — `{ data }`, no `method` discriminant. */
export function bareListResponse(itemSchema: JsonSchema): JsonSchema {
  return {
    type: "object",
    properties: { data: { type: "array", items: itemSchema } },
    required: ["data"],
    additionalProperties: true,
  };
}

/** Delete response — flat shape mirroring the canonical delete envelope. */
export function deleteResponse(): JsonSchema {
  return {
    type: "object",
    properties: {
      message: { type: "string", example: "Deleted successfully" },
      id: { type: "string", example: "507f1f77bcf86cd799439011" },
      soft: { type: "boolean", example: false },
    },
    additionalProperties: true,
  };
}

// ============================================================================
// HTTP Status Response Schemas
// ============================================================================

const ERROR_DESCRIPTIONS: Readonly<Record<number, string>> = {
  400: "Bad Request",
  401: "Unauthorized",
  403: "Forbidden",
  404: "Not Found",
  409: "Conflict",
  422: "Unprocessable Entity",
  429: "Too Many Requests",
  500: "Internal Server Error",
  503: "Service Unavailable",
};

/** Build an OpenAPI response entry for an `ErrorContract` at the given status. */
function errorResponse(status: number) {
  return {
    description: ERROR_DESCRIPTIONS[status] ?? "Error",
    content: {
      "application/json": { schema: errorContractSchema },
    },
  };
}

export const responses = {
  200: (schema: JsonSchema) => ({
    description: "Successful response",
    content: {
      "application/json": { schema },
    },
  }),

  201: (schema: JsonSchema) => ({
    description: "Created successfully",
    content: {
      "application/json": { schema: { ...schema, additionalProperties: true } },
    },
  }),

  400: errorResponse(400),
  401: errorResponse(401),
  403: errorResponse(403),
  404: errorResponse(404),
  409: errorResponse(409),
  500: errorResponse(500),
};

// ============================================================================
// Query Parameter Schemas
// ============================================================================

export const queryParams = {
  pagination: {
    page: {
      type: "integer",
      minimum: 1,
      default: 1,
      description: "Page number",
    },
    limit: {
      type: "integer",
      minimum: 1,
      maximum: 100,
      // No `default`: AJV would write it into the request, outranking the resource's defaultLimit.
      description: "Items per page (default: the resource's defaultLimit, else 20)",
    },
  },

  sorting: {
    sort: {
      type: "string",
      description: "Sort field (prefix with - for descending)",
      example: "-createdAt",
    },
  },

  filtering: {
    select: {
      description: "Fields to include (space-separated or object)",
      example: "name email createdAt",
    },
    populate: {
      description: "Relations to populate (comma-separated string or bracket-notation object)",
      example: "author,category",
    },
  },
};

/**
 * Get standard list query parameters schema
 */
export function getListQueryParams(): AnyRecord {
  return {
    type: "object",
    properties: {
      ...queryParams.pagination,
      ...queryParams.sorting,
      ...queryParams.filtering,
    },
    // Allow additional/complex query params (e.g., bracket-notation populate, filters)
    // Without this, qs-parsed nested objects like ?populate[author][select]=name would be rejected
    additionalProperties: true,
  };
}

// ============================================================================
// Default CRUD Schemas
// ============================================================================

/**
 * Default row/document schema when the resource declares none: `{}`, which
 * fast-json-stringify hands to `JSON.stringify`.
 *
 * NOT `{ type: 'object', additionalProperties: true }`: with no declared
 * properties that form walks every key of every row through fjs's generic
 * path — ~3.5x slower than `JSON.stringify` for the same bytes (pinned in
 * `tests/utils/default-crud-serialization.test.ts`). It never filtered a field
 * either, so it bought nothing. This is serializer-only: published OpenAPI
 * builds CRUD responses from the resource's own component schema.
 */
const genericItemSchema: JsonSchema = {};

/**
 * Recursively strip `example` keys from a schema object.
 * The `example` keyword is OpenAPI metadata — not standard JSON Schema —
 * and triggers Ajv strict mode errors when used on routes without the
 * `keywords: ['example']` AJV config (e.g., raw Fastify without createApp).
 */
function stripExamples<T>(schema: T): T {
  if (schema === null || typeof schema !== "object") return schema;
  if (Array.isArray(schema)) return schema.map(stripExamples) as T;

  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(schema as Record<string, unknown>)) {
    if (key === "example") continue;
    result[key] = stripExamples(value);
  }
  return result as T;
}

/**
 * Get default response schemas for all CRUD operations.
 *
 * The envelope is typed (its fields are known); rows and single documents
 * pass through as `{}` — see `genericItemSchema`. A resource that declares a
 * response schema with real `properties` gets typed row serialization, which
 * also drops undeclared fields.
 *
 * Note: `example` properties are stripped from defaults so they work with
 * any Fastify instance (not just createApp which adds `keywords: ['example']`).
 */
export function getDefaultCrudSchemas(): Record<string, Record<string, unknown>> {
  return stripExamples({
    list: {
      querystring: getListQueryParams(),
      response: { 200: listResponse(genericItemSchema) },
    },
    get: { response: { 200: genericItemSchema } },
    create: { response: { 201: genericItemSchema } },
    update: { response: { 200: genericItemSchema } },
    delete: { response: { 200: deleteResponse() } },
  });
}
