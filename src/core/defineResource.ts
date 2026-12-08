/**
 * Resource Definition — database-agnostic single source of truth.
 *
 * `defineResource()` is the main entry point for arc resources. It
 * runs a fixed seven-phase pipeline that produces a fully-validated
 * `ResourceDefinition`:
 *
 *   1. validate                  — fail-fast structural checks
 *   2. resolveIdField            — auto-derive `idField` from repository
 *   3. applyPresetsAndAutoInject — clone + apply presets + tenant rules
 *   4. resolveController         — reuse user controller or auto-build
 *   5. buildResource             — construct ResourceDefinition + verify
 *   6. wireHooks                 — preset + inline `config.hooks`
 *   7. resolveOpenApiSchemas     — adapter → parser listQuery → user
 *
 * Each phase has its own module under `./defineResource/`. This file
 * is the orchestrator only — it threads `resolvedConfig` between
 * phases and delegates every responsibility. The `ResourceDefinition`
 * class itself lives in `./defineResource/ResourceDefinition.ts`.
 *
 * The adapter is the only kit-specific part — every kit's factory plugs in
 * identically.
 *
 * @example
 * ```typescript
 * export default defineResource({
 *   name: 'product',
 *   adapter: createMongooseAdapter({ model: ProductModel, repository: repo }),
 *   presets: ['softDelete', 'slugLookup'],
 *   permissions: { list: allowPublic(), create: requireRoles(['admin']) },
 * });
 * ```
 */

import { readEnv } from "@classytic/primitives/environment";
import type { DataAdapter } from "@classytic/repo-core/adapter";
import { catalogFix } from "../meta/errorCatalog.js";
import { createPresetControllerHandle } from "../presets/controllerHandle.js";
import type { ActionsMap, AnyRecord, CrudSchemas, ResourceConfig } from "../types/index.js";
import { ArcBootError, type BootProblem, formatBootProblems } from "../utils/bootError.js";
import type { InternalResourceConfig } from "./defineResource/config.js";
import { assertKnownConfigKeys } from "./defineResource/configKeys.js";
import {
  assertConcurrencyCapability,
  assertTransactionCapability,
  resolveOrAutoCreateController,
} from "./defineResource/controller.js";
import { declaredConfigFacts, warnDeprecatedConfig } from "./defineResource/deprecations.js";
import type { ResourceDiagnostic } from "./defineResource/diagnostics.js";
import { wireHooks } from "./defineResource/hooks.js";
import { resolveIdField } from "./defineResource/idField.js";
import { normalizeResourceConfig } from "./defineResource/normalizeConfig.js";
import {
  applyPresetsAndAutoInject,
  collectUngatedCrudDiagnostics,
  computeHasCrudRoutes,
  resolvePresetRoutePermissions,
} from "./defineResource/presets.js";
import {
  type ResolvedResourceConfig,
  ResourceDefinition,
} from "./defineResource/ResourceDefinition.js";
import { collectSchemaSlotDiagnostics } from "./defineResource/schemaDiagnostics.js";
import { resolveOpenApiSchemas } from "./defineResource/schemas.js";
import {
  validateDefineResourceConfig,
  validateSecurityInvariants,
} from "./defineResource/validate.js";
import type { DeclarationOf, ResourcePath, ResourceWithActions } from "./inferResource.js";

/**
 * `TDoc` is **unconstrained** at this layer. The previous `TDoc
 * extends object` bound leaked out of `BaseController`'s
 * mixin-composition requirement into every host's adapter boundary:
 * Mongoose's `HydratedDocument<T>`, Prisma's generated row types,
 * and any domain interface without an explicit index signature all
 * failed to satisfy `Record<string, unknown>` even though at runtime
 * they ARE string-keyed objects. Hosts were forced to cast at every
 * adapter (`as RepositoryLike<Record<string, unknown>>`) — a type
 * escape with no runtime purpose, since arc's pipeline only reads
 * known envelope fields.
 *
 * The cast moved inside `resolveOrAutoCreateController` where
 * `BaseController<TDoc extends object>` actually requires it.
 * One internal boundary cast replaces N host-side casts.
 */
/**
 * With an `actions` literal, `resource.actions` is the exact captured map, not `ActionsMap | undefined`.
 * Both overloads record name, path, CRUD body schemas and actions for `InferResource`.
 */
export function defineResource<
  TDoc,
  TActions extends ActionsMap,
  TName extends string = string,
  TPrefix extends string = never,
  TSchemas extends Partial<CrudSchemas> = Partial<CrudSchemas>,
>(
  config: ResourceConfig<TDoc> & {
    name: TName;
    prefix?: TPrefix;
    customSchemas?: TSchemas;
    actions: TActions;
  },
): ResourceWithActions<
  TDoc,
  NoInfer<DeclarationOf<TDoc, TName, ResourcePath<TName, TPrefix>, TSchemas, TActions>>,
  TActions
>;
/** Without `actions`: `resource.actions` stays `ActionsMap | undefined`. */
export function defineResource<
  TDoc = AnyRecord,
  TName extends string = string,
  TPrefix extends string = never,
  TSchemas extends Partial<CrudSchemas> = Partial<CrudSchemas>,
>(
  config: ResourceConfig<TDoc> & { name: TName; prefix?: TPrefix; customSchemas?: TSchemas },
): ResourceDefinition<
  TDoc,
  NoInfer<DeclarationOf<TDoc, TName, ResourcePath<TName, TPrefix>, TSchemas, Record<never, never>>>
>;
/** Explicit type arguments (`defineResource<Doc>(...)`): name and path stay `string`. */
export function defineResource<TDoc, TActions extends ActionsMap>(
  config: ResourceConfig<TDoc> & { actions: TActions },
): ResourceWithActions<
  TDoc,
  NoInfer<DeclarationOf<TDoc, string, string, Partial<CrudSchemas>, TActions>>,
  TActions
>;
export function defineResource<TDoc = AnyRecord>(
  config: ResourceConfig<TDoc>,
): ResourceDefinition<
  TDoc,
  NoInfer<DeclarationOf<TDoc, string, string, Partial<CrudSchemas>, Record<never, never>>>
>;
export function defineResource<TDoc = AnyRecord>(
  config: ResourceConfig<TDoc>,
): ResourceDefinition<TDoc> {
  // Phase 0 — expand resource-level shorthands BEFORE validation /
  // CRUD-list resolution so every later phase observes the canonical
  // shape. The coordinator runs every expansion in a fixed order
  // (`referenceData` → `customRoutesOnly` → `crud:` allow-list); see
  // `./defineResource/normalizeConfig.ts`. Explicit narrow settings
  // always win over shorthands. Pure transformation — `config` itself
  // stays untouched; the rest of the pipeline reads the normalised copy.
  assertKnownConfigKeys(config);
  warnDeprecatedConfig(config);
  const normalisedConfig = normalizeResourceConfig(config);

  // Phase 1 — validate. Hard errors throw synchronously; non-fatal
  // diagnostics flow back as an array so they can be flushed through
  // the host's Fastify logger on first mount (see `buildResourcePlugin`).
  // `console.*` is reserved for `src/cli/` — the framework never speaks
  // directly to stdout from `src/`.
  let diagnostics: ResourceDiagnostic[] = [];
  if (!normalisedConfig.skipValidation) {
    diagnostics = validateDefineResourceConfig(normalisedConfig);
  } else {
    validateSecurityInvariants(normalisedConfig);
  }

  // Phase 2 — auto-derive idField from repository before presets see it.
  // Reads from the post-Phase-0 normalised config so all later phases
  // observe the resolved `disabledRoutes` / `disableDefaultRoutes`.
  const repository = normalisedConfig.adapter?.repository;
  const configWithId = resolveIdField(normalisedConfig, repository);

  // Phase 3 — apply presets + auto-inject tenant-field rules. Presets run before
  // the controller exists (they feed the auto-built one), so their route builders
  // get a handle that Phase 4 binds; its methods resolve per request.
  const presetController = createPresetControllerHandle(configWithId.name);
  const resolvedConfig = applyPresetsAndAutoInject<TDoc>(configWithId, presetController.controller);
  const hasCrudRoutes = computeHasCrudRoutes(resolvedConfig);

  // Post-preset diagnostic: CRUD ops that will mount with NO permission
  // gate (public-by-omission). Must read `resolvedConfig` — presets may
  // inject permissions, and flagging those would be a false positive.
  //
  // Strict mode (resource `strictPermissions: true` OR the
  // `ARC_STRICT_PERMISSIONS` env) makes ANY ungated CRUD op — read or write — a
  // FATAL error, so nothing ships public by omission. ON by default; an explicit
  // `false` (resource or env) downgrades it to a warning (write) or info (read).
  // NOT behind `skipValidation`. That flag means "skip SCHEMA validation" and is
  // set implicitly by `customRoutesOnly`, so hiding a security invariant behind
  // it let a documented-as-structural switch silently disable the ungated-write
  // check — including under `ARC_STRICT_PERMISSIONS`. Nothing is lost by running
  // it always: `collectUngatedCrudDiagnostics` returns [] when
  // `disableDefaultRoutes` is set, which is every `customRoutesOnly` resource.
  const strict =
    resolvedConfig.strictPermissions ?? readEnv(process.env).bool("ARC_STRICT_PERMISSIONS", true);
  diagnostics = diagnostics.concat(collectUngatedCrudDiagnostics(resolvedConfig, strict));
  diagnostics = diagnostics.concat(resolvePresetRoutePermissions(resolvedConfig, strict));
  diagnostics = diagnostics.concat(
    collectSchemaSlotDiagnostics(
      resolvedConfig,
      resolvedConfig.strictSchemas ?? readEnv(process.env).bool("ARC_STRICT_SCHEMAS", true),
    ),
  );

  // Fatal diagnostics (severity: "error") fail boot at define-time — the same
  // synchronous UX as `validateCustomRoutePermissions`. Aggregate all of them so
  // the host sees every offending resource slot at once.
  const fatal = diagnostics.filter((d) => d.severity === "error");
  if (fatal.length > 0) {
    const problems: BootProblem[] = fatal.map((d) => ({
      code: d.code,
      message: d.message,
      fix: catalogFix(d.code, "see the message"),
    }));
    throw new ArcBootError(
      formatBootProblems(`defineResource('${resolvedConfig.name}') refused`, problems),
      problems,
    );
  }

  // Phase 4 — reuse user controller or auto-create BaseController.
  // Internal cast widens TDoc to satisfy BaseController's bound; safe
  // at runtime (every doc is a string-keyed object) and bounded to
  // this one site so hosts never see it.
  const narrowedConfig = resolvedConfig as InternalResourceConfig<TDoc & AnyRecord>;
  const narrowedAdapter = configWithId.adapter as DataAdapter<TDoc & AnyRecord> | undefined;
  const controller = resolveOrAutoCreateController(
    narrowedConfig,
    narrowedAdapter,
    repository,
    hasCrudRoutes,
  );
  presetController.bind(controller);
  // Methods preset route builders read (`handler: controller.getBySlug`) must exist:
  // a missing one fails boot, not the first request. `skipValidation` defers it to
  // registration, where string-handler routes used to fail.
  const verifyPresetRoutes = () => presetController.verify(resolvedConfig.routes ?? []);
  if (!normalisedConfig.skipValidation) verifyPresetRoutes();

  // Phase 5 — build ResourceDefinition + validate controller methods
  const resource = new ResourceDefinition({
    ...resolvedConfig,
    adapter: configWithId.adapter,
    controller,
  } as ResolvedResourceConfig<TDoc>);

  if (!normalisedConfig.skipValidation && controller) resource._validateControllerMethods();

  // Phase 6 — wire preset hooks + inline config.hooks
  wireHooks(resource, narrowedConfig, configWithId.hooks);

  // Phase 7 — resolve OpenAPI schemas (non-fatal; failure leaves
  // _registryMeta undefined so registry consumers see "no metadata"
  // instead of a half-built object).
  if (!normalisedConfig.skipRegistry) {
    const registryMeta = resolveOpenApiSchemas(narrowedConfig);
    if (registryMeta) resource._registryMeta = registryMeta;
  }

  // Defer the transaction-CAPABILITY assertion to registration: this
  // function commonly runs at module import, before `beforeBoot()` connects,
  // and an unresolved topology reports `transactions: false` by design.
  const deferred: Array<() => void> = [];
  if (normalisedConfig.skipValidation) deferred.push(verifyPresetRoutes);
  if (resolvedConfig.transactional === true) {
    const name = resolvedConfig.name;
    deferred.push(() => assertTransactionCapability(repository, name));
  }
  if (resolvedConfig.concurrency) {
    const name = resolvedConfig.name;
    deferred.push(() => assertConcurrencyCapability(repository, name));
  }
  if (deferred.length > 0) resource._deferredChecks = deferred;

  // Attach boot-time diagnostics. `buildResourcePlugin` flushes them
  // through `fastify.log.warn` on first mount so the host's configured
  // logger handles framework output.
  if (diagnostics.length > 0) resource._diagnostics = diagnostics;
  resource._declared = declaredConfigFacts(config);

  return resource;
}

// Re-export `ResourceDefinition` so external imports
// (`@classytic/arc/core`, MCP integrations, registry, testing harness,
// host code) continue to resolve. The class itself lives next to its
// phase-module siblings under `./defineResource/`.
export { ResourceDefinition } from "./defineResource/ResourceDefinition.js";
