/**
 * QueryResolver - Composable query resolution logic extracted from BaseController.
 *
 * Resolves a request into parsed query options (pagination, filters, sorting,
 * select, populate) in a single pass. Applies org/tenant scope and policy
 * filters from the request metadata.
 *
 * Designed to be used standalone or composed into controllers.
 */

import { isProductionEnv } from "@classytic/primitives/environment";
import { DEFAULT_LIMIT, DEFAULT_SORT, DEFAULT_TENANT_FIELD } from "../constants.js";
import { arcLog } from "../logger/index.js";
import { conjoinPolicyFilters } from "../permissions/filter-merge.js";
import type { RequestScope } from "../scope/types.js";
import type {
  AnyRecord,
  ArcInternalMetadata,
  ControllerQueryOptions,
  IRequestContext,
  LookupOption,
  QueryParserInterface,
  RouteSchemaOptions,
  UserLike,
} from "../types/index.js";
import { createDomainError, ValidationError } from "../utils/errors.js";
import { ArcQueryParser } from "../utils/queryParser.js";
import {
  collectReadBlockedFields,
  pathTouchesBlocked,
  readBlockedForCaller,
} from "./fieldRulePredicates.js";
import { toRepositoryFilter } from "./repositoryFilter.js";
import { resolveTenancy } from "./tenancy.js";

// ============================================================================
// Configuration
// ============================================================================

export interface QueryResolverConfig {
  /** Query parser instance (default: Arc built-in parser) */
  queryParser?: QueryParserInterface;
  /** Maximum limit for pagination (default: 100) */
  maxLimit?: number;
  /** Default limit for pagination (default: 20) */
  defaultLimit?: number;
  /** How an offset page counts its total (default `'capped'`); `false` sends none, so the kit decides. */
  countStrategy?: "capped" | "exact" | "none" | false;
  /**
   * Default sort applied when the request doesn't specify one.
   *   - `string` — e.g. `'-createdAt'` (Mongo convention: leading `-` = DESC).
   *   - `false` — disable the default; resolved query has no `sort` clause.
   *     Use for SQL kits without a `createdAt` column.
   * Defaults to `'-createdAt'` for back-compat with mongokit consumers.
   */
  defaultSort?: string | false;
  /** Schema options for field sanitization */
  schemaOptions?: RouteSchemaOptions;
  /** Field name used for multi-tenant scoping (default: 'organizationId'). Set to `false` to disable. */
  tenantField?: string | false;
}

// ============================================================================
// Default Query Parser
// ============================================================================

const defaultParser = new ArcQueryParser();

export function getDefaultQueryParser(): QueryParserInterface {
  return defaultParser;
}

const log = arcLog("query");

/**
 * Deny-by-default (2.24 flip): `populate=` / `lookup=` with NO allowlist
 * configured is rejected — client-driven joins/population are an easy
 * accidental N+1 / expensive-join surface, and "absent means all" made
 * every resource opt into it silently. A one-shot dev log explains the
 * drop the first time a request hits it.
 */
let notedDeniedJoins = false;
function noteDeniedJoins(kind: "populate" | "lookups"): void {
  // Shared classifier, not a raw comparison: with `NODE_ENV=prod` the raw form treated a production
  // deployment as non-production and emitted this dev-only note in production logs.
  if (notedDeniedJoins || isProductionEnv(process.env.NODE_ENV)) return;
  notedDeniedJoins = true;
  log.warn(
    `client requested ${kind} but no allowlist is configured — DENIED (2.24 default flip; ` +
      "it was allow-all). Set schemaOptions.query.allowedPopulate / allowedLookups to enable " +
      "client-driven joins. (dev-only note, shown once)",
  );
}

// ============================================================================
// QueryResolver Class
// ============================================================================

export class QueryResolver {
  private queryParser: QueryParserInterface;
  private maxLimit: number;
  /** Set only when the HOST passed one — it outranks any parser's cap, at any time. */
  private readonly explicitMaxLimit: number | undefined;
  private defaultLimit: number;
  /** Set only when the resource declared `defaultLimit`: it outranks the parser's own default. */
  private readonly explicitDefaultLimit: number | undefined;
  /** `undefined` means "send no strategy" (caller passed `false`). */
  /** How an offset page counts its total, and facets their rows; `undefined` = the kit decides. */
  readonly countStrategy: "capped" | "exact" | "none" | undefined;
  /** `undefined` means "no default sort" (caller passed `false`). */
  private defaultSort: string | undefined;
  private readonly explicitDefaultSort: boolean;
  private schemaOptions: RouteSchemaOptions;
  private tenantField: string | false;

  constructor(config: QueryResolverConfig = {}) {
    this.queryParser = config.queryParser ?? getDefaultQueryParser();
    /**
     * Precedence: explicit config → the PARSER's own cap → framework default.
     *
     * The middle term is the fix. A resource that writes
     * `new QueryParser({ maxLimit: 1000 })` has already answered "how large may a page
     * be?", and arc previously ignored that and applied 100 anyway. Three layers each
     * capping independently, lowest wins, no signal — a chart-of-accounts picker
     * returned 100 of 696 rows and rendered "No accounts found", while the resource
     * AND the repository were both configured for 1000.
     *
     * Note it reads `config.queryParser`, NOT `this.queryParser`. The fallback default
     * parser declares its own generous cap, so deferring to it would silently raise the
     * ceiling from 100 to 1000 on every endpoint that never configured one — a widening
     * nobody asked for. Only a parser the resource EXPLICITLY supplied counts as an
     * answer; a test pins exactly this.
     */
    this.explicitMaxLimit = config.maxLimit;
    this.maxLimit = config.maxLimit ?? config.queryParser?.maxLimit ?? 100;
    this.defaultLimit = config.defaultLimit ?? DEFAULT_LIMIT;
    this.explicitDefaultLimit = config.defaultLimit;
    this.countStrategy =
      config.countStrategy === false ? undefined : (config.countStrategy ?? "capped");
    // `false` → opt out entirely (no default sort). `undefined` → framework
    // default (`-createdAt`, mongokit convention). Any string passes through.
    this.defaultSort =
      config.defaultSort === false ? undefined : (config.defaultSort ?? DEFAULT_SORT);
    // Whether the HOST named a default sort, as opposed to inheriting the
    // framework's. Only the framework's is silently withdrawn when the parser
    // forbids the field — a host's own choice gets a boot diagnostic instead,
    // because a contradiction they wrote is theirs to resolve.
    this.explicitDefaultSort = config.defaultSort !== undefined && config.defaultSort !== false;
    this.schemaOptions = config.schemaOptions ?? {};
    this.tenantField = config.tenantField !== undefined ? config.tenantField : DEFAULT_TENANT_FIELD;
  }

  /** The fields the list parser accepts as URL filters; `undefined` when it declares none. */
  get allowedFilterFields(): readonly string[] | undefined {
    return this.queryParser.allowedFilterFields;
  }

  /**
   * Swap the underlying parser. Mutates in place so the resolver instance
   * stays referentially stable (hosts capturing a `queryResolver` ref via
   * `defineResource({ controller })` keep that ref valid). Single source of
   * truth — pairs with `BaseCrudController.setQueryParser()`.
   */
  setParser(parser: QueryParserInterface): void {
    this.queryParser = parser;
    /**
     * The swapped-in parser's cap applies too — swapping is how most resources supply
     * theirs.
     *
     * Deferring only in the constructor was not enough: `setQueryParser()` mutates the
     * resolver in place so captured references stay valid, so a resource that declares
     * `new QueryParser({ maxLimit: 1000 })` arrives HERE, not through `config`. The
     * constructor-only version of this fix looked right, passed its unit tests, and
     * changed nothing at runtime — the chart of accounts still served 100 of 696.
     *
     * An explicit `config.maxLimit` still wins; that is a host decision and outranks a
     * package default either way.
     */
    if (this.explicitMaxLimit === undefined && parser.maxLimit !== undefined) {
      this.maxLimit = parser.maxLimit;
    }
  }

  /**
   * The default sort, but only when the parser permits the field.
   *
   * A resource declaring `allowedSortFields` has stated exactly what may be
   * sorted on. Arc then applied its OWN default of `-createdAt` on top, and
   * mongokit 3.31 REJECTS a sort outside the allowlist rather than dropping it —
   * so every list call on such a resource answered 400, `Blocked sort field not
   * in allowlist: createdAt`. REST and MCP alike; the endpoint was unusable, and
   * nothing the caller sent could avoid it.
   *
   * A general default must never outrank a specific declaration, so the
   * FRAMEWORK default withdraws. A HOST-declared `defaultSort` is left alone —
   * that contradiction is its author's to resolve, and `defineResource` reports
   * it as a boot diagnostic instead of arc silently picking a winner.
   */
  private permittedDefaultSort(): string | undefined {
    const sort = this.defaultSort;
    if (sort === undefined || this.explicitDefaultSort) return sort;
    const allowed = this.queryParser.allowedSortFields;
    if (!allowed || allowed.length === 0) return sort;
    const fields = sort
      .split(",")
      .map((s) => s.trim().replace(/^-/, ""))
      .filter(Boolean);
    if (fields.every((f) => allowed.includes(f))) return sort;
    this.noteWithdrawnDefaultSort(sort, allowed);
    return undefined;
  }

  private notedWithdrawnSort = false;

  /**
   * The withdrawn default leaves the list with NO sort from arc, and the repository then applies its
   * OWN default: mongokit sorts by `-createdAt`, which the allowlist just excluded and which usually has
   * no index. Every page then reads and sorts every matching row (IMS lab S1, 2026-12-12: the incident
   * list, ~400 documents examined per 20 returned). Said once per resource, outside production.
   */
  private noteWithdrawnDefaultSort(sort: string, allowed: readonly string[]): void {
    if (this.notedWithdrawnSort || isProductionEnv(process.env.NODE_ENV)) return;
    this.notedWithdrawnSort = true;
    log.warn(
      `no defaultSort declared and the framework default '${sort}' is outside allowedSortFields ` +
        `[${allowed.join(", ")}]: lists send no sort, so the repository's own default applies ` +
        "(mongokit: -createdAt), usually with no index behind it. Declare defaultSort on an indexed " +
        "field. (dev-only note, shown once per resource)",
    );
  }

  /**
   * The row scope a list read applies, in the record dialect: `base` AND the permission
   * layer's `_policyFilters` AND the tenant filter `resolveTenancy` decides. `resolve`
   * builds every list filter from it; reads that cannot take the parsed query (search) use
   * it alone.
   */
  scopeFilter(arcContext: ArcInternalMetadata | undefined, base?: AnyRecord): AnyRecord {
    const policyFilters = arcContext?._policyFilters;
    let filters: AnyRecord = conjoinPolicyFilters(base, policyFilters);
    const tenancy = resolveTenancy(arcContext, this.tenantField);
    if (tenancy.mode === "scoped" && !policyFilters?.[tenancy.field]) {
      // Only set if not already set by multiTenant preset — conjoined, so it
      // can't clobber (or be clobbered by) an existing constraint on the key.
      filters = conjoinPolicyFilters(filters, { [tenancy.field]: tenancy.orgId });
    }
    return filters;
  }

  /**
   * Resolve a request into parsed query options -- ONE parse per request.
   * Combines what was previously _buildContext + _parseQueryOptions + _applyFilters.
   */
  resolve(req: IRequestContext, meta?: ArcInternalMetadata): ControllerQueryOptions {
    /**
     * Strip `_policyFilters` BEFORE the parse, not after.
     *
     * **Reachable only when a CLIENT puts it in the URL.** Trusted policy is a
     * request DECORATION (`request._policyFilters`, set by the permission
     * middleware) that `createRequestContext` lifts into `metadata` — it never
     * enters `req.query`, which is Fastify's parsed querystring. So the key
     * arriving here is always user-supplied, always inert (the authoritative
     * copy is read from `arcContext` below), and must simply not reach the
     * parser.
     *
     * The previous `delete` ran on `parsed.filters` — AFTER
     * `queryParser.parse()` — so on the one path that needed it, it could
     * never run: a KIT parser validates every key against the resource's
     * `allowedFilterFields` and throws during the parse, before the cleanup
     * line. Arc's own parser skips the key via `RESERVED_QUERY_PARAMS`, so the
     * two parsers disagreed on the same request: arc ignored a probe, kits
     * 400'd it.
     *
     * Stripping here makes them agree, and agrees with arc. Nothing is
     * weakened — the client's value was already inert — but note the trade:
     * under a kit parser `?_policyFilters=…` used to be a loud 400 and is now
     * silently dropped. The alternative, teaching every kit's reserved-key list
     * about an arc-internal key, spreads one framework's leak across the
     * ecosystem for the same outcome.
     *
     * Copy only when present: the hot path allocates nothing, and `req.query`
     * is never mutated (it is shared with the rest of the request).
     */
    const rawQuery = req.query as AnyRecord | undefined;
    let query = rawQuery;
    if (rawQuery && "_policyFilters" in rawQuery) {
      const { _policyFilters: _ignored, ...rest } = rawQuery;
      query = rest;
    }
    // Pagination controls arc owns: never handed to a parser that would read them as filters.
    const keyset = readKeysetControls(query);
    if (keyset.stripped) query = keyset.query;

    const parsed = this.queryParser.parse(query);

    /**
     * Client-supplied keys only, and BEFORE the policy conjunction below: trusted policy
     * legitimately filters on hidden fields (`requireOwnership('userId')` emits exactly that),
     * so checking the conjoined result would reject the framework's own restrictions.
     */
    const arcContext = meta ?? (req.metadata as ArcInternalMetadata | undefined);
    this.assertNoBlockedReadKeys(
      parsed.filters as AnyRecord | undefined,
      parsed.sort,
      readBlockedForCaller(this.schemaOptions, req, arcContext),
    );

    // Enforce limits
    // Request, then the resource's defaultLimit, then the parser's default, then the global one.
    const named = query?.limit !== undefined && query?.limit !== "";
    const pageSize = named ? parsed.limit : (this.explicitDefaultLimit ?? parsed.limit);
    const limit = Math.min(Math.max(1, pageSize || this.defaultLimit), this.maxLimit);
    // The parser may already have clamped `parsed.limit`; the ask is read from the raw query.
    const asked = Number(query?.limit);
    const requestedLimit =
      Number.isFinite(asked) && Math.floor(asked) > limit ? Math.floor(asked) : undefined;
    // Keyset when asked for (`mode=keyset`) or anchored by a cursor; offset page 1 otherwise.
    const after = parsed.after;
    const before = keyset.before;
    const keysetMode = keyset.mode === "keyset" || after !== undefined || before !== undefined;
    const page = keysetMode ? undefined : parsed.page ? Math.max(1, parsed.page) : 1;

    // Convert sort object to string if needed
    const sortString = parsed.sort
      ? Object.entries(parsed.sort)
          .map(([k, v]) => (v === -1 ? `-${k}` : k))
          .join(",")
      : this.permittedDefaultSort();

    // Preserve parsed select format (object from MongoKit, string from Arc parser)
    // Sanitize blocked fields regardless of format
    const rawSelect = parsed.select ?? (req.query?.select as string | undefined);

    // Build filters with policy + tenant scope applied. Both `parsed.filters`
    // (parser output) and `_policyFilters` (permission layer) are records in the
    // Mongo operator dialect — never repo-core IR (that appears only after the
    // `toRepositoryFilter` step below). So we compose them with
    // `conjoinPolicyFilters` (logical AND) rather than `Object.assign`: a
    // security restriction can never be silently overwritten by a same-key
    // user-supplied filter, and vice-versa. Records only in, IR out.
    const filters = this.scopeFilter(arcContext, parsed.filters as AnyRecord | undefined);

    // Normalize `$`-operator policy/query filters (`$or` from requireGrant,
    // `$and` from conjoinPolicyFilters, `$gte` from the Mongo-dialect parser)
    // to the portable repo-core Filter IR so every kit's query path compiles
    // them. Flat equality filters pass through unchanged. See
    // {@link toRepositoryFilter}.
    const portableFilters = toRepositoryFilter(filters);

    return {
      page,
      limit,
      ...(requestedLimit !== undefined ? { requestedLimit } : {}),
      sort: sortString,
      select: this.sanitizeSelectAny(rawSelect, this.schemaOptions),
      populate: this.sanitizePopulate(parsed.populate, this.schemaOptions),
      // Advanced populate options — sanitized against allowedPopulate
      populateOptions: this.sanitizePopulateOptions(parsed.populateOptions, this.schemaOptions),
      // Lookup/join options from MongoKit 3.4+ QueryParser (maps to $lookup / SQL JOIN)
      lookups: this.sanitizeLookups(parsed.lookups, this.schemaOptions, arcContext?._scope),
      filters: portableFilters,
      // MongoKit features
      search: parsed.search,
      ...(after !== undefined ? { after } : {}),
      ...(before !== undefined ? { before } : {}),
      ...(keysetMode ? { mode: "keyset" as const } : {}),
      ...(!keysetMode && this.countStrategy ? { countStrategy: this.countStrategy } : {}),
      user: req.user as UserLike | undefined,
      context: arcContext,
    };
  }

  /**
   * Sanitize select — preserves the input format (string, array, or object).
   * This is critical for db-agnostic support: MongoKit returns object projections,
   * Mongoose uses space-separated strings, SQL adapters may use arrays.
   */
  private sanitizeSelectAny(
    select: string | string[] | Record<string, 0 | 1> | undefined,
    schemaOptions: RouteSchemaOptions,
  ): string | string[] | Record<string, 0 | 1> | undefined {
    const blockedFields = this.getBlockedFields(schemaOptions);
    if (blockedFields.length === 0) return select;
    const exclusion = (): Record<string, 0> =>
      Object.fromEntries(blockedFields.map((field) => [field, 0] as const));
    if (!select) return exclusion();

    // Object projection: { name: 1, email: 1, password: 0 }
    if (typeof select === "object" && !Array.isArray(select)) {
      const sanitized: Record<string, 0 | 1> = {};
      for (const [field, val] of Object.entries(select)) {
        if (!this.isBlockedProjection(field, blockedFields)) sanitized[field] = val;
      }
      return Object.keys(sanitized).length > 0 ? sanitized : exclusion();
    }

    // Array: ['name', 'email', '-password']
    if (Array.isArray(select)) {
      const sanitized = select.filter((f) => !this.isBlockedProjection(f, blockedFields));
      return sanitized.length > 0 ? sanitized : exclusion();
    }

    // String: "name email -password" or "name,email,-password"
    const fields = select.split(/[\s,]+/).filter(Boolean);
    const sanitized = fields.filter((f) => !this.isBlockedProjection(f, blockedFields));
    return sanitized.length > 0 ? sanitized.join(" ") : exclusion();
  }

  /** Sanitize populate fields */
  private sanitizePopulate(
    populate: unknown,
    schemaOptions: RouteSchemaOptions,
  ): string[] | undefined {
    if (!populate) return undefined;

    // 2.11.2: typed via `RouteSchemaOptions['query']` extension — no cast.
    const allowedPopulate = schemaOptions.query?.allowedPopulate;
    const requested =
      typeof populate === "string"
        ? populate.split(",").map((p) => p.trim())
        : Array.isArray(populate)
          ? populate.map(String)
          : [];

    if (requested.length === 0) return undefined;

    // Deny-by-default: no allowlist means NO client-driven populate.
    if (!allowedPopulate) {
      noteDeniedJoins("populate");
      return undefined;
    }

    const sanitized = requested.filter((p) => allowedPopulate.includes(p));
    return sanitized.length > 0 ? sanitized : undefined;
  }

  /** Sanitize advanced populate options against allowedPopulate */
  private sanitizePopulateOptions(
    options: import("../types/index.js").PopulateOption[] | undefined,
    schemaOptions: RouteSchemaOptions,
  ): import("../types/index.js").PopulateOption[] | undefined {
    if (!options || options.length === 0) return undefined;

    const allowedPopulate = schemaOptions.query?.allowedPopulate;

    // Deny-by-default: no allowlist means NO client-driven populate.
    if (!allowedPopulate) {
      noteDeniedJoins("populate");
      return undefined;
    }

    const sanitized = options.filter((opt) => allowedPopulate.includes(opt.path));
    return sanitized.length > 0 ? sanitized : undefined;
  }

  /**
   * Client lookups, deny-by-default. An allowed one is structurally validated, and its joined side
   * is filtered by the resource's server-owned `LookupPolicy.scope` — the base collection's tenant
   * filter never reaches a join, and a client-supplied `where` is replaced, never merged.
   */
  private sanitizeLookups(
    lookups: LookupOption[] | undefined,
    schemaOptions: RouteSchemaOptions,
    scope: RequestScope | undefined,
  ): LookupOption[] | undefined {
    if (!lookups || lookups.length === 0) return undefined;

    const allowedLookups = schemaOptions.query?.allowedLookups;

    // Deny-by-default: no allowlist means NO client-driven lookups.
    if (!allowedLookups) {
      noteDeniedJoins("lookups");
      return undefined;
    }

    const validFieldName = /^[a-zA-Z_][a-zA-Z0-9_.]*$/;

    const sanitized = lookups.flatMap((lookup) => {
      // Validate required fields exist and are safe strings
      if (!lookup.from || !lookup.localField || !lookup.foreignField) return [];
      if (!validFieldName.test(lookup.from)) return [];
      if (!validFieldName.test(lookup.localField)) return [];
      if (!validFieldName.test(lookup.foreignField)) return [];
      const policy = Object.hasOwn(allowedLookups, lookup.from)
        ? allowedLookups[lookup.from]
        : undefined;
      return policy ? [{ ...lookup, where: policy.scope({ scope }) }] : [];
    });

    return sanitized.length > 0 ? sanitized : undefined;
  }

  /**
   * Read-side allowlist gate for `select=` / `populate=`.
   *
   * Only `hidden: true` blocks. `systemManaged` is a *write* rule and
   * doesn't gate visibility — see `core/fieldRulePredicates.ts`.
   */
  private getBlockedFields(schemaOptions: RouteSchemaOptions): string[] {
    const blocked = collectReadBlockedFields(schemaOptions);
    return blocked ? Array.from(blocked) : [];
  }

  /**
   * Is this projection path blocked — by its own name, or by a hidden ANCESTOR?
   *
   * `hidden: { secret: true }` hides the object, and an exact-name match left its children
   * reachable: `?select=secret.value` projected the very field the rule exists to withhold.
   * A rule on a parent covers everything under it, which is what "hidden" already means to
   * whoever wrote it.
   */
  private isBlockedProjection(path: string, blockedFields: string[]): boolean {
    return pathTouchesBlocked(path.replace(/^-/, ""), new Set(blockedFields));
  }

  /**
   * Refuse a read that FILTERS or SORTS on a field this caller may not read.
   *
   * `hidden` was enforced on the surfaces that RETURN a value — the response, `select=`,
   * `_distinct`, aggregations — but a filter key never returns the field, it INTERROGATES it:
   * `?passwordHash[like]=^ab` narrows the result set, so the row count answers a question about
   * a value the caller may not read. A resource with no `allowedFilterFields` was a blind
   * existence oracle over every hidden field it declared.
   *
   * Rejected rather than dropped, unlike `select`. Dropping a projection narrows what comes
   * back; dropping a filter WIDENS the rows, which is the silent-permissive shape this
   * framework fails loudly on everywhere else.
   *
   * Compound keys (`$or`, `$and`) are walked, because the offending key can be nested inside
   * one. A dotted path is blocked by its own name or by a hidden ancestor, so a rule on
   * `secret` also covers `secret.value`.
   */
  private assertNoBlockedReadKeys(
    filters: AnyRecord | undefined,
    sort: string | Record<string, unknown> | undefined,
    blocked: ReadonlySet<string> | null,
  ): void {
    if (!blocked) return;

    const offenders = new Set<string>();
    // Every ancestor, not just the first segment: a hidden `a.b` also covers `a.b.c`.
    const isBlocked = (key: string): boolean => pathTouchesBlocked(key, blocked);

    // Depth is already bounded by the parser; the cap only stops a pathological structure.
    const walk = (node: unknown, depth: number, under = ""): void => {
      if (depth > 8 || !node || typeof node !== "object") return;
      if (Array.isArray(node)) {
        for (const item of node) walk(item, depth + 1, under);
        return;
      }
      for (const [key, value] of Object.entries(node)) {
        // `$or` / `$and` / `$nor` hold branches; a `$`-key is never a field name.
        if (key.startsWith("$")) {
          walk(value, depth + 1, under);
          continue;
        }
        const path = under ? `${under}.${key}` : key;
        if (isBlocked(path)) offenders.add(path);
        // `{ variants: { $elemMatch: { cost } } }` names its field one level down.
        else walk(value, depth + 1, path);
      }
    };

    walk(filters, 0);

    // A parser may hand back either dialect: `{ field: -1 }` or `"-field,other"`.
    const sortKeys =
      typeof sort === "string"
        ? sort
            .split(",")
            .map((s) => s.trim().replace(/^-/, ""))
            .filter(Boolean)
        : Object.keys(sort ?? {});
    for (const key of sortKeys) {
      // Ordering by a parent orders by what it holds, and a cursor carries it.
      if (pathTouchesBlocked(key, blocked, { descendants: true })) offenders.add(key);
    }

    if (offenders.size === 0) return;
    const fields = [...offenders];
    throw new ValidationError(
      `Cannot filter or sort on hidden field(s): ${fields.join(", ")}`,
      fields.map((field) => ({ field, message: "Field is not readable" })),
    );
  }
}

/**
 * `mode` and `before` — lifted out of the query so no
 * parser reads them as filters. An unknown `mode` is refused with a closed code.
 */
function readKeysetControls(query: AnyRecord | undefined): {
  query: AnyRecord | undefined;
  stripped: boolean;
  mode?: "offset" | "keyset";
  before?: string;
} {
  if (!query || !("mode" in query || "before" in query)) return { query, stripped: false };
  const { mode, before, ...rest } = query;
  if (mode !== undefined && mode !== "offset" && mode !== "keyset") {
    throw createDomainError(
      "arc.pagination.invalid_mode",
      `mode must be 'offset' or 'keyset', got '${String(mode)}'`,
      400,
    );
  }
  if (before !== undefined && (typeof before !== "string" || before === "")) {
    throw new ValidationError("before must be a non-empty cursor string", [
      { field: "before", message: "a cursor from a page's prev" },
    ]);
  }
  return {
    query: rest,
    stripped: true,
    ...(mode !== undefined ? { mode } : {}),
    ...(typeof before === "string" ? { before } : {}),
  };
}
