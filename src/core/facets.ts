/**
 * Resource facets: `GET /<resource>/facets?fields=a,b&<list filters>` answers row counts per
 * distinct value of each requested field, under the list's own filter compilation, row policy
 * and tenant scope. Each field's counts drop that field's own filter and keep every other one.
 * Pinned in `tests/core/facets.test.ts`.
 */

import { ARC_ERROR_CODES } from "@classytic/repo-core/errors";
import type { FacetBucket, StandardRepo } from "@classytic/repo-core/repository";
import { createDomainError } from "../utils/errors.js";

/** `defineResource({ facets })`: the closed list of fields a caller may count by. */
export interface ResourceFacetsConfig {
  /** Scalar fields. Each must be a field the list may filter on, and readable. */
  fields: readonly string[];
  /** Buckets per field, most rows first. Default 50, at most {@link FACETS_MAX_BUCKETS}. */
  maxBuckets?: number;
  /** Server time bound per facet read (ms); the kit's deployment default applies otherwise. */
  timeoutMs?: number;
}

export interface NormalizedFacets {
  fields: ReadonlySet<string>;
  maxBuckets: number;
  timeoutMs?: number;
}

/** `{ <field>: [{ value, count }] }`, in the order the caller asked. */
export type FacetsResponse = Record<string, FacetBucket[]>;

export const FACETS_DEFAULT_BUCKETS = 50;
export const FACETS_MAX_BUCKETS = 1000;

/** The query key naming the facet fields; never a filter. */
export const FACETS_FIELDS_PARAM = "fields";

/** Response header listing the fields whose buckets were capped at `maxBuckets`. */
export const FACETS_TRUNCATED_HEADER = "x-facets-truncated";

/** Boot-time shape check; the controller checks the fields against its parser and field rules. */
export function normalizeFacets(
  resourceName: string,
  config: ResourceFacetsConfig,
): NormalizedFacets {
  const where = `[arc] Resource "${resourceName}" facets`;
  if (!Array.isArray(config.fields) || config.fields.length === 0) {
    throw new Error(`${where}: \`fields\` must name at least one field.`);
  }
  const fields = new Set<string>();
  for (const field of config.fields) {
    if (typeof field !== "string" || !/^[A-Za-z_][A-Za-z0-9_.]*$/.test(field)) {
      throw new Error(`${where}: "${String(field)}" is not a field path.`);
    }
    if (fields.has(field)) throw new Error(`${where}: "${field}" is declared twice.`);
    fields.add(field);
  }
  const maxBuckets = config.maxBuckets ?? FACETS_DEFAULT_BUCKETS;
  if (!Number.isInteger(maxBuckets) || maxBuckets < 1 || maxBuckets > FACETS_MAX_BUCKETS) {
    throw new Error(`${where}: \`maxBuckets\` must be an integer from 1 to ${FACETS_MAX_BUCKETS}.`);
  }
  if (
    config.timeoutMs !== undefined &&
    (!Number.isInteger(config.timeoutMs) || config.timeoutMs < 1)
  ) {
    throw new Error(`${where}: \`timeoutMs\` must be a positive integer.`);
  }
  return {
    fields,
    maxBuckets,
    ...(config.timeoutMs !== undefined ? { timeoutMs: config.timeoutMs } : {}),
  };
}

/** A repository that implements repo-core's optional `facetCounts`. */
export function hasFacetCounts<T extends object>(
  repo: T | null | undefined,
): repo is T & { facetCounts: NonNullable<StandardRepo<unknown>["facetCounts"]> } {
  return (
    repo !== null && repo !== undefined && typeof Reflect.get(repo, "facetCounts") === "function"
  );
}

/** The requested facet fields: a comma list or a repeated param, each one declared. */
export function readFacetFields(raw: unknown, spec: NormalizedFacets): string[] {
  const values = (Array.isArray(raw) ? raw : [raw])
    .flatMap((v) => (typeof v === "string" ? v.split(",") : []))
    .map((v) => v.trim())
    .filter((v) => v.length > 0);
  if (values.length === 0) {
    throw createDomainError(
      ARC_ERROR_CODES.FACETS_FIELDS_REQUIRED,
      `Name the facet fields: ?${FACETS_FIELDS_PARAM}=${[...spec.fields].join(",")}`,
      400,
      { allowed: [...spec.fields] },
    );
  }
  const unique = [...new Set(values)];
  const refused = unique.filter((field) => !spec.fields.has(field));
  if (refused.length > 0) {
    throw createDomainError(
      ARC_ERROR_CODES.FACETS_FIELD_NOT_ALLOWED,
      `Not a declared facet: ${refused.join(", ")}. Declared: ${[...spec.fields].join(", ")}.`,
      400,
      { refused, allowed: [...spec.fields] },
    );
  }
  return unique;
}

/**
 * The query without `fields` and, when `exclude` is given, without every key that filters on
 * it (`status`, `status[in]`, a nested `status: { in }`), so the list parser compiles the rest.
 */
export function facetQuery(
  query: Record<string, unknown>,
  exclude?: string,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(query)) {
    if (key === FACETS_FIELDS_PARAM) continue;
    if (exclude !== undefined && (key === exclude || key.startsWith(`${exclude}[`))) continue;
    out[key] = value;
  }
  return out;
}
