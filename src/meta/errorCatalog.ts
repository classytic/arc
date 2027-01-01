/**
 * Every error code arc emits, with when it happens and what to do. Rendered to
 * `dist/agent-docs/errors.md` (one anchor per code) and read by boot errors for their `fix` line.
 * Wire codes are typed against repo-core's `ARC_ERROR_CODES`, so a new wire code without an
 * entry fails the build; `tests/meta/error-catalog.test.ts` checks boot codes both ways.
 */

import type { ArcErrorCode } from "@classytic/repo-core/errors";

export type ArcErrorKind = "wire" | "detail" | "internal" | "boot" | "diagnostic";

export interface ArcErrorEntry {
  readonly kind: ArcErrorKind;
  /** HTTP status, for wire codes. */
  readonly status?: number;
  /** When arc emits it. */
  readonly when: string;
  /** What to change. */
  readonly fix: string;
}

const w = (status: number, when: string, fix: string): ArcErrorEntry => ({
  kind: "wire",
  status,
  when,
  fix,
});

/** The `arc.*` codes on the wire `ErrorContract`. */
export const ARC_WIRE_ERRORS = {
  "arc.error": w(500, "An `ArcError` thrown without a code.", "Throw with a specific `code`."),
  "arc.bad_request": w(
    400,
    "A bare 400 with no more specific code.",
    "Read `message`; fix the request.",
  ),
  "arc.unauthorized": w(
    401,
    "No valid credential on the request.",
    "Send a valid bearer token, session or API key.",
  ),
  "arc.forbidden": w(
    403,
    "The caller is authenticated but a permission check refused.",
    "Use a principal that holds the role or scope the route declares (`x-arc-permission` in OpenAPI).",
  ),
  "arc.not_found": w(
    404,
    "No such route, or no document the caller may read with that id.",
    "Check the URL and id; a document outside the caller's tenant is also 404.",
  ),
  "arc.conflict": w(
    409,
    "The write conflicts with the stored state.",
    "Re-read the document and retry with current values.",
  ),
  "arc.payload_too_large": w(
    413,
    "The body exceeds the configured limit.",
    "Send less, or raise `bodyLimit` / the multipart limits.",
  ),
  "arc.unsupported_media_type": w(
    415,
    "The `Content-Type` is not accepted by the route.",
    "Send `application/json` (or `multipart/form-data` on upload routes).",
  ),
  "arc.unprocessable_entity": w(
    422,
    "The request is well-formed but cannot be applied.",
    "Read `details`; change the input.",
  ),
  "arc.rate_limited": w(
    429,
    "The caller exceeded a rate limit.",
    "Wait for `Retry-After`, then retry.",
  ),
  "arc.internal_error": w(
    500,
    "An unexpected server error; the message is masked outside development.",
    "Look up `correlationId` in the server log.",
  ),
  "arc.not_implemented": w(
    501,
    "The adapter or kit does not support the operation.",
    "Use a kit that implements it, or drop the feature on this resource.",
  ),
  "arc.bad_gateway": w(
    502,
    "An upstream dependency answered badly.",
    "Retry; check the upstream service.",
  ),
  "arc.service_unavailable": w(503, "A dependency is unavailable.", "Retry after `Retry-After`."),
  "arc.gateway_timeout": w(504, "An upstream call timed out.", "Retry; check upstream latency."),
  "arc.validation_error": w(
    400,
    "The body, query or params failed the route schema.",
    "Read `details[]`: each entry has the `path` and the rule that failed.",
  ),
  "arc.invalid_id": w(
    400,
    "The id is not valid for the resource's id field.",
    "Send an id in the resource's id format.",
  ),
  "arc.invalid_action": w(
    400,
    "`POST /:id/action` named an action the resource does not declare.",
    "Use one of the declared actions (`arc describe` lists them).",
  ),
  "arc.unsupported_api_version": w(
    400,
    "The requested API version is not served.",
    "Request a supported version.",
  ),
  "arc.precondition_failed": w(
    412,
    "A stale `If-Match`.",
    "Re-read the document (its `ETag`) and retry.",
  ),
  "arc.auth.invalid_token_type": w(
    401,
    "A refresh token was used as an access token, or the reverse, or the token has no `type` claim (one signed with `app.jwt.sign()`).",
    'Send the access token; sign one with `app.auth.issueTokens()`, which stamps `type: "access"`.',
  ),
  "arc.auth.token_revoked": w(401, "The token was revoked.", "Sign in again."),
  "arc.auth.revocation_check_failed": w(
    401,
    "The revocation check failed; arc fails closed.",
    "Fix the `isRevoked` store; the request is denied until it answers.",
  ),
  "arc.auth.misconfigured": w(
    500,
    "Auth is configured inconsistently.",
    "Fix the `auth` option on `createApp`.",
  ),
  "arc.auth.service_error": w(
    500,
    "The auth provider itself failed, not the credential.",
    "Check the auth provider's health.",
  ),
  "arc.elevation.auth_required": w(
    401,
    "`x-arc-scope: platform` without an authenticated user.",
    "Authenticate before asking for platform scope.",
  ),
  "arc.elevation.forbidden": w(
    403,
    "`x-arc-scope: platform` from a user without a platform role.",
    "Use a user with a platform role, or drop the header.",
  ),
  "arc.org.selection_required": w(
    403,
    "The route needs an organization and the request names none.",
    "Send `x-organization-id`, or set an active organization.",
  ),
  "arc.org.access_denied": w(
    403,
    "The caller is not a member of the named organization.",
    "Use an organization the caller belongs to.",
  ),
  "arc.tier_required": w(
    403,
    "A host tier gate refused; `details` carries `requiredMode` and `currentMode`.",
    "Upgrade the plan or mode the gate names.",
  ),
  "arc.idempotency_key_required": w(
    400,
    "The route requires an `Idempotency-Key` header.",
    "Send `Idempotency-Key: <deterministic id of this operation>`.",
  ),
  "arc.idempotency_key_reused": w(
    422,
    "The key already named an operation with a different body.",
    "Use a new key for a different body; resend the same body to replay.",
  ),
  "arc.idempotency_body_unfingerprintable": w(
    400,
    "The body is too deep to fingerprint.",
    "Flatten the body.",
  ),
  "arc.idempotency_conflict": w(
    409,
    "The same key is still executing.",
    "Retry after `Retry-After`.",
  ),
  "arc.circuit_open": w(
    503,
    "A circuit breaker is open for a dependency.",
    "Retry after `Retry-After`.",
  ),
  "arc.unavailable": w(
    503,
    "A capacity limit or dependency refused the request.",
    "Retry after `Retry-After`.",
  ),
  "arc.rate_limit_unavailable": w(
    503,
    "The shared rate-limit store is down and the route counts only against it (`onOutage: 'deny'`).",
    "Restore the store, or choose another `storeFallback.onOutage`.",
  ),
  "arc.write_verb.contract_violation": w(
    500,
    "A host write verb broke its contract (for example `create` returned nothing).",
    "Return the written document from the verb.",
  ),
  "arc.adapter.capability_required": w(
    501,
    "The resource needs an adapter capability the kit lacks.",
    "Use a kit with the capability, or drop the feature.",
  ),
  "arc.no_adapter": w(
    500,
    "A CRUD route ran on a resource with no adapter.",
    "Give the resource an `adapter`, or `crud: false`.",
  ),
  "arc.pagination.invalid_mode": w(
    400,
    "The `mode` query param is neither `offset` nor `keyset`.",
    "Send `mode=offset` or `mode=keyset`, or omit it.",
  ),
  "arc.facets.fields_required": w(400, "`GET /facets` named no field.", "Pass `fields=a,b`."),
  "arc.facets.field_not_allowed": w(
    400,
    "`GET /facets` named a field the resource does not declare.",
    "Use a field from the resource's `facets` config.",
  ),
  "arc.aggregation.max_groups_exceeded": w(
    400,
    "The aggregation produced more groups than allowed.",
    "Narrow the filter or the date range.",
  ),
  "arc.aggregation.required_filter_missing": w(
    400,
    "The aggregation needs a filter the request omits.",
    "Send the filters the aggregation declares as required.",
  ),
  "arc.aggregation.required_date_range_missing": w(
    400,
    "The aggregation needs a date range.",
    "Send the date-range params it declares.",
  ),
  "arc.aggregation.date_range_exceeded": w(
    400,
    "The date range is wider than allowed.",
    "Narrow the range.",
  ),
  "arc.event.validation_error": w(
    400,
    "An event payload failed its declared schema.",
    "Publish a payload matching the event's schema and version.",
  ),
  "arc.realtime.unfilterable": w(
    400,
    "A realtime subscription filter arc cannot evaluate.",
    "Use a filter on declared, filterable fields.",
  ),
  "arc.jobs.policy_unsupported": w(
    400,
    "The job queue cannot honour the requested policy.",
    "Use a policy the jobs driver supports.",
  ),
  "arc.streamline.invalid_body": w(
    400,
    "A workflow call body is not valid.",
    "Send the workflow's input shape.",
  ),
  "arc.streamline.missing_input_envelope": w(
    400,
    "A workflow call is missing its `input` envelope.",
    "Nest the input under `input`.",
  ),
  "arc.streamline.unknown_envelope_keys": w(
    400,
    "A workflow call has keys outside the envelope.",
    "Nest them under `input`.",
  ),
  "arc.purge.chunked_required": w(
    400,
    "A purge is too large to run in one pass.",
    "Run it chunked.",
  ),
  "arc.purge.unsupported_strategy": w(
    400,
    "The resource's purge strategy is not supported by its kit.",
    "Declare a strategy the kit supports in `onTenantDelete`.",
  ),
  "arc.purge.no_bulk_op": w(
    501,
    "The kit has no bulk operation for the purge.",
    "Use a kit with bulk delete or update.",
  ),
  "arc.mcp.tool_name_collision": w(
    500,
    "Two sources produce the same MCP tool name.",
    "Rename one action or route, or set `mcp.name` overrides.",
  ),
} as const satisfies Record<ArcErrorCode, ArcErrorEntry>;

const d = (kind: ArcErrorKind, when: string, fix: string): ArcErrorEntry => ({ kind, when, fix });

/** Codes outside `arc.*`: field-level details, usage quotas, boot problems and resource diagnostics. */
export const ARC_OTHER_ERRORS = {
  validation_error: d(
    "detail",
    "A field in `details[]` failed validation.",
    "Fix the field named by `path`.",
  ),
  required: d(
    "detail",
    "A required multipart file field is missing.",
    "Send the file field named by `path`.",
  ),
  unknown_properties: d(
    "detail",
    "An MCP action input carried keys the action schema does not declare.",
    "Send only the keys the tool's input schema lists.",
  ),
  duplicate_key: d(
    "detail",
    "A unique index refused the write.",
    "Use a value that is not taken for the field in `path`.",
  ),
  "quota.exceeded": {
    kind: "wire",
    status: 429,
    when: "The caller's plan quota is used up.",
    fix: "Wait for the quota window or raise the plan.",
  },
  "quota.unavailable": {
    kind: "wire",
    status: 503,
    when: "The usage store could not answer.",
    fix: "Retry; check the usage store.",
  },
  "quota.meter_missing": {
    kind: "wire",
    status: 500,
    when: "`requireQuota` names a meter the usage plugin does not define.",
    fix: "Declare the meter in `usagePlugin`.",
  },
  "arc.transport_unavailable": d(
    "internal",
    "A Redis event transport refused a publish; set on the in-process `Error.code`, read by outbox failure policies, never on the wire.",
    "Restore Redis; the outbox retries the row.",
  ),
  "boot-failed": d(
    "boot",
    "More than one boot problem; `details.problems` lists each.",
    "Fix every listed problem; each has its own code.",
  ),
  "field-path-malformed": d(
    "boot",
    "A field permission's path has an empty, index or bracketed segment.",
    "Write field names joined by dots; an array is crossed by its name alone (`lines.cost`).",
  ),
  "field-path-not-in-schema": d(
    "boot",
    "A field permission names a path the resource's schema does not have, so it would guard nothing.",
    "Correct the path, or state `computed: true` on a value the schema does not hold.",
  ),
  "config-unknown-key": d(
    "boot",
    "A resource, route, action or `arcPlugins` config carries a key arc does not read.",
    "Remove it, or correct the spelling the error suggests.",
  ),
  "mcp-invalid-pattern": d(
    "boot",
    "An MCP tool input schema declares a `pattern` that is not a valid regular expression.",
    "Fix the regex in the schema the error names; arc never drops a constraint it cannot compile.",
  ),
  "mcp-invalid-tool-name": d(
    "boot",
    "A generated or `mcp.name` tool name falls outside the MCP charset (1-128 of A-Z a-z 0-9 _ . -).",
    "Set `mcp.name` on the action, route or aggregation, or `mcp: { name }` on the resource.",
  ),
  "config-removed-key": d(
    "boot",
    "A resource, route or action config carries a key arc removed.",
    "Use the replacement the error names (`ARC_REMOVALS` in `@classytic/arc/meta`).",
  ),
  "config-invalid": d(
    "boot",
    "`validateResourceConfig` found a structural error (name, prefix, preset, route shape).",
    "Apply the suggestion printed with the field.",
  ),
  "permissions-not-function": d(
    "boot",
    "A `permissions` slot holds something other than a PermissionCheck function.",
    "Use `allowPublic()`, `requireAuth()` or `requireRoles([...])`.",
  ),
  "route-permissions-missing": d(
    "boot",
    "A custom route declares no `permissions`.",
    "Add `permissions: allowPublic()` or a real check; nothing mounts public by omission.",
  ),
  "route-capability-taken": d(
    "boot",
    "Two routes or verbs publish the same `capability` key.",
    "Rename one route's `capability`.",
  ),
  "action-name-collision": d(
    "boot",
    "An action is named like a CRUD operation.",
    "Rename the action.",
  ),
  "action-handler-missing": d(
    "boot",
    "An action definition has no handler function.",
    "Give `actions.<name>.handler` a function.",
  ),
  "action-permissions-not-function": d(
    "boot",
    "An action's `permissions` is not a PermissionCheck function.",
    "Use a PermissionCheck (`requireRoles([...])`, ...).",
  ),
  "after-response-platform-mismatch": d(
    "boot",
    "The after-response seam is already installed, and a different platform `waitUntil` was passed later.",
    "Pass the platform `waitUntil` once, to `createApp({ waitUntil })`.",
  ),
  "fetch-wait-until-missing": d(
    "boot",
    "`toFetchHandler({ afterResponse: 'waitUntil' })` was called with no platform `waitUntil` to hand work to.",
    "Pass the runtime's ctx as the third argument, set `createApp({ waitUntil })`, or use `afterResponse: 'await'`.",
  ),
  "outbox-boot-check-timeout": d(
    "boot",
    "Warning, not a refusal: the outbox store did not report its backlog within the boot check's budget (the share of `pluginTimeout` the drain leaves); boot continued and the readiness check stays red until a reading shows the outbox delivering.",
    "Usually a slow store under load. If it repeats on a healthy host, check the outbox collection's indexes and the store's server, or raise `createApp({ pluginTimeout })`.",
  ),
  "outbox-option-invalid": d(
    "boot",
    "An outbox module `health` option (`probeTimeoutMs`) has a value arc cannot use.",
    "Pass a positive number of milliseconds, or omit the option for its default.",
  ),
  "outbox-readiness-read-timeout": d(
    "diagnostic",
    "Warning: the outbox store did not answer the readiness check's read within 80% of `health.probeTimeoutMs`; the check reported red and the next probe reads afresh.",
    "A slow or hung store: check the outbox collection's indexes and the store's server, or raise `health.probeTimeoutMs`.",
  ),
  "outbox-drain-unguarded": d(
    "boot",
    "The outbox-admin drain route was configured with neither a non-empty `secret` nor a `verify` function, so it would mount open.",
    "Set `drain.secret` (CRON_SECRET) or `drain.verify`; an unset env var must not mount an open drain.",
  ),
  "pressure-option-invalid": d(
    "boot",
    "A pressure option has a value arc cannot use: `thresholds.degraded` above `thresholds.saturated`, or a signal's `saturatedAt` that is not a positive number.",
    "Keep `degraded` at or below `saturated`, and pass a positive number for `saturatedAt` (or omit it for its default).",
  ),
  "rate-limit-option-invalid": d(
    "boot",
    "A `rateLimit.storeFallback` option (a timing, `fleetSize`), an `onOutage` mode, or an `algorithm` / `burst` setting has a value arc cannot use, or `token-bucket` was combined with an option it has no meaning for (`store`, `continueExceeding`, `exponentialBackoff`, `ban`).",
    "Use a positive number for timings, a positive integer for `fleetSize` and `burst`, `memory` / `deny` / `allow` for `onOutage`, `fixed` / `token-bucket` for `algorithm`; drop the option the message names.",
  ),
  "trusted-proxies-invalid": d(
    "boot",
    "`createApp({ trustedProxies })` trusts nothing, names an unknown option, or lists a range that is not an address, a CIDR or `loopback` / `linklocal` / `uniquelocal`.",
    "Name the proxies in front of the app (`cloudflare: true`, `hops`, `cidrs`), or omit `trustedProxies` when clients connect directly.",
  ),
  "trusted-proxies-conflict": d(
    "boot",
    "`trustProxy` and `trustedProxies` are both set; `trustedProxies` derives Fastify's `trustProxy`, so two settings would give two client addresses.",
    "Keep `trustedProxies` and drop `trustProxy`.",
  ),
  "rate-limit-deny-skip-on-error": d(
    "boot",
    "`onOutage: 'deny'` was combined with `skipOnError: true`, which would let the refused request through.",
    "Drop `skipOnError`; the store fallback never errors otherwise.",
  ),
  "idempotency-selfcheck-timeout": d(
    "boot",
    "Warning, not a refusal: the idempotency store did not answer the boot self-check's probe within its budget (half of `pluginTimeout`, at most 5s); boot continued, with the adapter's per-read key checks as the runtime backstop.",
    "Usually a slow first round trip (a loaded machine, a cold pool, a remote cluster). If it repeats on a healthy host: open the store's connection before `createApp` registers plugins (a Mongoose connection that is not open buffers every call) and check the store's server and indexes.",
  ),
  "rate-limit-warmup-exceeds-plugin-timeout": d(
    "boot",
    "`rateLimit.storeFallback.warmupMs` is not below `pluginTimeout`, so a slow store would fail boot.",
    "Lower `warmupMs` or raise `createApp({ pluginTimeout })`.",
  ),
  "lookup-policy-invalid": d(
    "boot",
    "`schemaOptions.query.allowedLookups` is not a map of `{ scope }` functions.",
    "Map each collection to `{ scope: ({ scope }) => filter }`.",
  ),
  "repo_core.field_rule.nested_path": d(
    "boot",
    "A `fieldRules` key names a nested path, which no rule consumer matches.",
    "Declare the rule on the top-level field.",
  ),
  "crud-public-by-omission": d(
    "diagnostic",
    "A CRUD operation mounts with no permission declared.",
    "Declare it: `allowPublic()` when it really is public, or a real check.",
  ),
  "preset-route-public-by-omission": d(
    "diagnostic",
    "A preset adds a route with no permission.",
    "Give the preset's route a permission (`routes(permissions, controller)`).",
  ),
  "preset-controller-method-missing": d(
    "boot",
    "A preset route names a controller method that does not exist.",
    "Implement the method, or drop the preset.",
  ),
  "schema.slot_wrapper": d(
    "diagnostic",
    "An action `schema` or a route slot is a `{ body: X }` wrapper, which validates nothing.",
    "Pass the schema itself: `schema: X`, or `body: X` in a route slot.",
  ),
  "field-rule-redundant-immutable": d(
    "diagnostic",
    "`immutable` and `immutableAfterCreate` are both set.",
    "Keep `immutable`.",
  ),
  "field-rule-redundant-system-managed": d(
    "diagnostic",
    "`systemManaged` and `readonly` are both set.",
    "Keep one.",
  ),
  "field-rule-redundant-hidden": d(
    "diagnostic",
    "`hidden` and `aggregable: false` are both set.",
    "Keep `hidden`.",
  ),
  "filter-field-reserved-name": d(
    "diagnostic",
    "A filterable field is named like a reserved query param.",
    "Rename the field or stop filtering on it.",
  ),
  "pagination-cap-mismatch": d(
    "diagnostic",
    "The query parser's page cap exceeds the repository's, so pages are truncated silently.",
    "Align `maxLimit` on the parser and the repository.",
  ),
  "history.audit_unavailable": d(
    "diagnostic",
    "`history: true` without an audit store.",
    "Enable `audit` with a store, or drop `history`.",
  ),
  "lazy-bridge-mismatch": d(
    "diagnostic",
    "A lazily bridged adapter disagrees with the resource.",
    "Return the adapter from the `resources` factory instead of a bridge.",
  ),
  "auth-jwt-secret-missing": d(
    "boot",
    "Auth is on but no JWT secret or authenticator is configured.",
    "Set `auth.jwt.secret` (or `auth.authenticate`), or pass `auth: false`.",
  ),
  "distributed-requires-shared-store": d(
    "boot",
    "`runtime: 'distributed'` with a memory-backed store.",
    "Pass shared adapters under `stores`, or use `runtime: 'memory'`.",
  ),
  "runtime-memory-state": d(
    "boot",
    "Process-local state in a deployment declared multi-instance.",
    "Use shared stores, or declare `runtime: 'memory'`.",
  ),
  "production-runtime-undeclared": d(
    "boot",
    "The production preset without an explicit `runtime`.",
    "Set `runtime: 'memory'` (one instance) or `'distributed'` (replicas).",
  ),
  "role-declares-resources": d(
    "boot",
    "A worker role process declares HTTP resources.",
    "Remove `resources`/`resourceDir` from that process, or change the role.",
  ),
  "module-not-arc-module": d(
    "boot",
    "A `modules` entry is not an arc module.",
    "Build it with `defineModule`.",
  ),
  "module-empty-name": d("boot", "A module has an empty name.", "Name the module."),
  "duplicate-module": d("boot", "Two modules share a name.", "Rename one."),
  "missing-dependency": d(
    "boot",
    "A module depends on a module that is not mounted.",
    "Mount the dependency, or drop `dependsOn`.",
  ),
  "self-dependency": d(
    "boot",
    "A module depends on itself.",
    "Remove it from its own `dependsOn`.",
  ),
  "module-cycle": d(
    "boot",
    "Modules depend on each other in a cycle.",
    "Break the cycle; move the shared part down.",
  ),
  "module-facts-not-serialisable": d(
    "boot",
    "A module's `facts` cannot be serialised.",
    "Keep facts to plain JSON values.",
  ),
  "module-events-unavailable": d(
    "boot",
    "A module uses events but no event plugin is registered.",
    "Enable the events plugin.",
  ),
  "duplicate-owner": d("boot", "Two modules claim to publish the same event.", "Keep one owner."),
  "outside-namespace": d(
    "boot",
    "A module publishes an event outside its namespace.",
    "Prefix the event with the module's name.",
  ),
  "no-publisher": d(
    "boot",
    "A module consumes an event no module publishes.",
    "Mount the publisher, or drop the handler.",
  ),
  "duplicate-event-handler": d(
    "boot",
    "Two handlers share one name for an event.",
    "Rename one handler.",
  ),
  "ambiguous-event-handlers": d(
    "boot",
    "Handlers for one event cannot be told apart.",
    "Name each handler.",
  ),
  "event-handler-retry-with-boundary": d(
    "boot",
    "An event handler sets both `retry` and an error `boundary`.",
    "Pick one: retry the handler, or contain its errors.",
  ),
  "event-handler-placement-undeclared": d(
    "boot",
    "An API or relay process on a broadcast transport has event handlers with no `placement` (`eventHandlerPlacement.undeclared: 'error'`).",
    "Declare `placement: 'once'` (side effect) or `'process'` (own cache) on each named handler.",
  ),
  "durable-without-outbox": d(
    "boot",
    "A durable event is declared with no outbox.",
    "Mount `createOutboxModule`.",
  ),
  "durable-consumer-undeclared": d(
    "boot",
    "A durable event's consumer is not declared.",
    "Declare the consumer on the module.",
  ),
  "duplicate-scheduled-job": d("boot", "Two scheduled jobs share a name.", "Rename one."),
  "duplicate-health-check": d("boot", "Two health checks share a name.", "Rename one."),
  "doctor-node-version": d(
    "diagnostic",
    "`arc doctor`: the running Node.js is older than 22.",
    "Run arc on Node.js 22 or newer.",
  ),
  "doctor-arc-dependency": d(
    "diagnostic",
    "`arc doctor`: `@classytic/arc` is not in the project's dependencies.",
    "`npm install @classytic/arc`.",
  ),
  "doctor-fastify-version": d(
    "diagnostic",
    "`arc doctor`: `fastify` is missing or older than 5.",
    "`npm install fastify@5`.",
  ),
  "doctor-tsconfig": d(
    "diagnostic",
    "`arc doctor`: no tsconfig.json, or a `moduleResolution` other than NodeNext, Node16 or Bundler.",
    'Set `"moduleResolution": "NodeNext"` (or `"Bundler"`).',
  ),
  "doctor-optional-dependency": d(
    "diagnostic",
    "`arc doctor`: an optional plugin (`@fastify/rate-limit`, `@fastify/helmet`, `@fastify/cors`) is not installed, so its feature is off.",
    "Install it when the app needs the feature.",
  ),
  "doctor-env-var": d(
    "diagnostic",
    "`arc doctor`: an env var an installed dependency or `.env.example` implies is set neither in the environment nor in `.env`.",
    "Set it in the environment or `.env`.",
  ),
  "doctor-trust-proxy-unset": d(
    "diagnostic",
    "`arc doctor`: the source calls `createApp` and sets neither `trustProxy` nor `trustedProxies`.",
    "Set `trustedProxies` (Cloudflare, hops, CIDRs) or `trustProxy`: behind a load balancer or Cloudflare `request.ip` is otherwise the proxy's.",
  ),
  "doctor-readiness-checks-missing": d(
    "diagnostic",
    "`arc doctor`: the source declares no readiness checks, so `/_health/ready` never reports not_ready.",
    "Add module `healthChecks` or `arcPlugins.health.checks`.",
  ),
  "doctor-entry-load-failed": d(
    "diagnostic",
    "`arc doctor <entry>`: importing the entry threw (a missing file, or a `defineResource` refusal).",
    "Fix the error in the message; `arc doctor` imports the entry and never boots it.",
  ),
  "doctor-resource-scan": d(
    "diagnostic",
    "`arc doctor <entry>`: the entry exports no `defineResource()` result, so no resource check ran.",
    "Point doctor at the file that exports the resources (a module, an array or each resource).",
  ),
  "doctor-deprecated-spelling": d(
    "diagnostic",
    "`arc doctor <entry>`: a resource or route uses a spelling `ARC_DEPRECATIONS` lists.",
    "Use the replacement the message names (`ARC_DEPRECATIONS` in `@classytic/arc/meta`).",
  ),
  "doctor-raw-handler-unjustified": d(
    "diagnostic",
    "`arc doctor <entry>`: a `rawHandler` route is not a stream, file, webhook or redirect, so it skips validation, field rules, hooks, audit and MCP.",
    "Move the function to `handler: (ctx) => ...` with `routeInput`; keep `rawHandler` for streams, raw-body webhooks, files and redirects.",
  ),
  "doctor-route-input-missing": d(
    "diagnostic",
    "`arc doctor <entry>`: a function `handler` on POST, PUT or PATCH declares no body schema.",
    "Spread `...routeInput({ body: z.strictObject({ ... }) })` into the route.",
  ),
  "doctor-strict-schemas-off": d(
    "diagnostic",
    "`arc doctor <entry>`: the resource sets `strictSchemas: false`.",
    "Remove `strictSchemas: false` and fix the schema slots it was hiding.",
  ),
  "doctor-strict-permissions-off": d(
    "diagnostic",
    "`arc doctor <entry>`: the resource sets `strictPermissions: false`, so an ungated CRUD slot mounts public.",
    "Remove `strictPermissions: false` and declare every gate (`allowPublic()` when it is public).",
  ),
  "doctor-idempotency-undeclared": d(
    "diagnostic",
    "`arc doctor <entry>`: a mutating custom route or action declares no idempotency, so a retried call runs twice.",
    "Declare `config: { idempotency: { required: true } }` on the route or `idempotency: { required: true }` on the action when a retry must not repeat it; `{ required: false }` states it may.",
  ),
  "doctor-agents-md-stale": d(
    "diagnostic",
    "`arc doctor`: AGENTS.md exists and its arc block differs from the installed arc's.",
    "Run `arc doctor --fix` or `arc agents-md`.",
  ),
} as const satisfies Record<string, ArcErrorEntry>;

export type ArcCatalogCode = keyof typeof ARC_WIRE_ERRORS | keyof typeof ARC_OTHER_ERRORS;

/** Every catalogued code, wire and other. */
export const ARC_ERROR_CATALOG: Readonly<Record<string, ArcErrorEntry>> = {
  ...ARC_WIRE_ERRORS,
  ...ARC_OTHER_ERRORS,
};

/** Where the rendered reference sits inside an installed arc. */
export const ERROR_DOCS_PATH = "node_modules/@classytic/arc/dist/agent-docs/errors.md";

/** The markdown anchor for `code` (lowercase, dots and dashes kept). */
export function errorDocAnchor(code: string): string {
  return code.toLowerCase().replace(/[^a-z0-9_.-]/g, "");
}

/** The catalogued fix for `code`, or `fallback` for a code arc does not own (a module invariant). */
export function catalogFix(code: string, fallback: string): string {
  return ARC_ERROR_CATALOG[code]?.fix ?? fallback;
}
