/**
 * `cache` on an aggregation, served from the app's `QueryCache`: every `materialized` one, and any
 * other whose repository has no kit `cachePlugin`. A repository with the plugin caches for itself.
 */

import { buildQueryKey } from "../../cache/keys.js";
import type { QueryCache } from "../../cache/QueryCache.js";
import { getClientId, getUserId, type RequestScope } from "../../scope/types.js";
import type { UserLike } from "../../types/base.js";
import type { AnyRecord } from "../../types/index.js";
import { getUserId as getRawUserId } from "../../utils/userHelpers.js";
import type { AggregationCacheConfig } from "./types.js";

/** Who asks. An aggregation run without it is never cached. */
export interface AggregationCaller {
  readonly scope: RequestScope;
  readonly user?: unknown;
}

/** Repository options that differ per request and decide no row; `user` is keyed by its id. */
const UNKEYED_OPTIONS = new Set(["requestId", "traceId", "user"]);

/**
 * Run `compute` through the query cache. The key holds `request` (all the computation is given:
 * the compiled filter with the permission's row policy, dates, sort, limit), every tenant option,
 * and the caller's scope with its roles: two callers who may see different rows never share an entry.
 */
export async function readCached(args: {
  readonly resource: string;
  readonly aggregation: string;
  readonly request: AnyRecord;
  readonly compute: () => Promise<readonly AnyRecord[]>;
  readonly config: AggregationCacheConfig | undefined;
  readonly queryCache: QueryCache | undefined;
  readonly tenantOptions: AnyRecord;
  readonly caller: AggregationCaller | undefined;
}): Promise<{ rows: readonly AnyRecord[]; headers: Record<string, string> }> {
  const { resource, aggregation, request, compute, config, queryCache, caller } = args;
  if (!config || !queryCache || !caller) return { rows: await compute(), headers: {} };

  const { scope } = caller;
  const { organizationId, userId: optionUserId } = args.tenantOptions;
  const userId =
    (typeof optionUserId === "string" ? optionUserId : undefined) ??
    getUserId(scope) ??
    getRawUserId(caller.user as UserLike | null);
  // Signed in, but nothing tells this caller from the next one: sharing would be a guess.
  if (!userId && !getClientId(scope) && (scope.kind !== "public" || caller.user)) {
    return { rows: await compute(), headers: {} };
  }

  const [version, ...tagVersions] = await Promise.all([
    queryCache.getResourceVersion(resource),
    ...(config.tags ?? []).map((tag) => queryCache.getTagVersion(tag)),
  ]);
  const key = buildQueryKey(
    resource,
    `aggregation:${aggregation}`,
    version,
    {
      request,
      options: Object.fromEntries(
        Object.entries(args.tenantOptions).filter(([name]) => !UNKEYED_OPTIONS.has(name)),
      ),
      scope,
      tagVersions,
    },
    userId,
    typeof organizationId === "string" ? organizationId : undefined,
  );
  const { staleTime, gcTime, tags, swr } = config;
  const { data, status } = await queryCache.readThrough(key, compute, {
    ...(staleTime !== undefined ? { staleTime } : {}),
    ...(gcTime !== undefined ? { gcTime } : {}),
    ...(tags ? { tags: [...tags] } : {}),
    swr: swr ?? true,
  });
  return { rows: data, headers: { "x-cache": status } };
}

/** Whether the repository has the kit's `cachePlugin`, seen by the `repo.cache` handle it attaches. */
export const kitServesCache = (repo: unknown): boolean =>
  typeof (repo as { cache?: { invalidateByTags?: unknown } } | null | undefined)?.cache
    ?.invalidateByTags === "function";

/** The aggregations whose declared `cache` nothing would carry out, each with what would fix it. */
export function unservedCacheDeclarations(
  aggregations: Record<
    string,
    { readonly cache?: AggregationCacheConfig; readonly materialized?: unknown }
  >,
  repo: unknown,
  queryCache: QueryCache | undefined,
): string[] {
  if (queryCache) return [];
  const appCache =
    "arc's query cache (createApp({ arcPlugins: { queryCache: true } }) or queryCachePlugin)";
  return Object.entries(aggregations).flatMap(([name, { cache, materialized }]) => {
    if (!cache || (!materialized && kitServesCache(repo))) return [];
    return materialized
      ? [`"${name}" (materialized) needs ${appCache}`]
      : [
          `"${name}" needs ${appCache}, or the kit's cache on its repository (repo.use(cachePlugin({ adapter })) from @classytic/repo-core/cache)`,
        ];
  });
}
