# Schema pipeline

**Summary**: How a resource's validation + OpenAPI/MCP schemas are assembled — two halves, six steps, one precedence rule. Read this BEFORE touching anything schema-shaped; the 2.21 precedence bug lived here for months because the layering was undocumented.
**Sources**: src/core/defineResource/schemas.ts (registry half), src/core/defineResource/plugin.ts (route half), src/core/schemaOptions.ts.
**Last updated**: 2026-07-29 (input/output conversion direction — 2.31).

---

## Two halves

1. **Registry/OpenAPI half** — `resolveOpenApiSchemas` (schemas.ts, Phase 7 of defineResource). Produces the metadata that feeds `arc docs`, introspection, and MCP tool schemas.
2. **Route-validation half** — `buildGeneratedCrudSchemas` (plugin.ts). Produces the Fastify `schema` objects that actually validate requests.

Both start from the same `adapter.generateSchemas()` output; they diverge in what they layer on top. A change to one half usually needs a mirror check in the other.

## Registry half — six steps, in order

```
adapter.generateSchemas(schemaOptions, { idField, resourceName })
  → stripSystemManagedFromBodyRequired   fieldRules.systemManaged off required[] (props stay)
  → cleanLegacyObjectIdParams            custom idField ⇒ drop ObjectId pattern on params.id
  → layerQueryParserListQuery            parser getQuerySchema() REPLACES listQuery wholesale
  → applyResourcePaginationCaps          resource defaultLimit/maxLimit onto listQuery
  → mergeUserOpenApiOverrides            config.openApiSchemas — wins over everything
  → convertOpenApiSchemas                Zod → JSON Schema
```

Non-fatal by design: any step throwing degrades to `undefined` metadata with a warn — the resource boots, docs degrade visibly. Every step is pinned by `tests/core/schema-pipeline.test.ts` (characterization — one test per step, with the failure isolation case).

## Route half — the precedence rule

`buildGeneratedCrudSchemas(openApi, customSchemas)`: auto-gen builds per-op schemas from the adapter output, then customSchemas layers on top **part-level**:

- A customised schema PART (`body` / `params` / `querystring` / `response`) **replaces** the generated part wholesale. A body schema is a complete wire contract, not a patch.
- Parts the custom schema does NOT touch keep their auto-gen (custom `body` never erases generated `params`).
- Ops with no customSchemas entry keep full auto-gen.

**History (why this is a rule, not a preference):** a deep merge would UNION `required[]` — a custom body describing a *different* wire shape (legacy controllers mapping public bodies onto kernel models) would still demand the model's required fields, which breaks every such resource once its kit generates schemas. Pinned by `tests/core/custom-schemas-precedence.test.ts` + `resource-plugin-schema-synthesis.test.ts`.

## Zod v4 everywhere a schema slot exists (pinned 2.22)

Every schema slot arc accepts — `customSchemas.{op}.{body,querystring,params,response[status]}`, `routes[].schema.*`, and `actionSchemas` — takes a plain JSON Schema **or** a Zod v4 schema. Conversion is ONE-TIME at route registration via `convertRouteSchema`/`toJsonSchema` (`z.toJSONSchema()`, `draft-7` target for Fastify's AJV; `openapi-3.0` for docs); zod stays an optional peer (lazy import; plain JSON Schema passes through untouched). DX notes: `z.number().positive()` → draft-7 numeric `exclusiveMinimum` (AJV-valid), `z.coerce.number()` querystrings coerce under createApp's `coerceTypes: true` (URL parts only: bodies compile on a `coerceTypes: false` AJV unless `ajv.coerceBody`), and a `z.object` RESPONSE schema doubles as a field-stripping contract (`additionalProperties: false` — undeclared repo fields never reach the wire). The wiring predates 2.22; the route-layer zod path was untested until `tests/core/zod-route-schemas.test.ts` pinned all slots live.

## Choosing the right knob (decision table)

| Situation | Use |
|---|---|
| Server-computed field the model marks `required` (totals, org id) | `schemaOptions.fieldRules: { field: { systemManaged: true } }` |
| Wire shape ≠ model shape (service-driven create, legacy wire) | `customSchemas: { create: { body } }` — body replaces generated; params/listQuery stay |
| Field must never appear in docs at all | `schemaOptions.excludeFields` |
| Whole resource has no meaningful generated schema | `schemaGenerator: false` on the adapter (last resort — kills OpenAPI for that resource; prefer customSchemas) |
| Doc-only tweak (examples, descriptions) | `openApiSchemas` overrides (registry half only — does NOT affect validation) |

## Related
- [[core]] — defineResource phases
- [[gotchas]] — `select` never normalized; systemManaged vs preserveForElevated


## Zod conversion direction

A Zod schema has TWO shapes and `z.toJSONSchema()` emits one. Arc converts by direction:

| Slot | `io` | Why |
|---|---|---|
| `body`, `querystring`, `params`, `headers`, `createBody`, `updateBody`, `listQuery` | `input` | validates what the client SENDS — before defaults fill in and transforms run |
| `response`, `entity` | `output` | describes what the server RETURNS — after they apply |

Zod's default is `output`. Converting a request with it marks every `.default()` field `required`, so a legal request omitting one is rejected with a 400 naming a property the client was never meant to send — and a `.transform()` degrades to `{}`, switching validation off for that property.

**`z.object()` vs `z.strictObject()`**: input mode omits `additionalProperties: false` for a plain `z.object()`, because it STRIPS unknown keys rather than erroring — extra keys are legal input. Use `z.strictObject()` when the wire contract must reject them; it keeps the constraint in both modes.

`.meta({ title, description, examples })` flows straight into the emitted JSON Schema (via `z.globalRegistry`), so OpenAPI and MCP descriptions come free — no parallel annotation layer.

**Targets**: Zod types `target` as `… | ({} & string)`, so an unrecognized value is not rejected — it just matches no internal branch and silently falls back to draft-2020-12. `draft-7` is safe (Zod normalizes it to `draft-07`); `openapi-3.1` is not, so arc maps it to `draft-2020-12` explicitly — the correct dialect, since OAS 3.1 aligned with JSON Schema 2020-12.

## Every stated rule runs (`core/inputRules.ts`)

`statesCodeRule(schema)` walks the zod def for what JSON Schema leaves out: a `custom` or `overwrite` check, a transform, a string format with no pattern. A slot that states one gets a preHandler (`inputRulesPreHandler`) that runs the zod schema on what AJV let through and refuses with the AJV wire. AJV keeps only the TYPE of a node with an `overwrite` check (`leaveChangedValuesToZod`): its length, pattern and format describe the trimmed value, so AJV refused valid input on the raw one. `headers`, `response` and OpenAPI keep them. It never replaces the input: zod fills defaults, and a default in a PATCH overwrites a stored value. It runs before tenant injection and the author's preHandlers, so the caller is judged on what they sent. A list querystring is judged on its declared keys only, because the parser's keys share it. Actions get it from `withCheckedInput`. `routeInput` and `crudInput({ parse: true })` register their handler with `markParser`: that slot is not checked twice, and MCP, which has no preHandlers, runs the same parse. Pinned by `tests/core/stated-rules-run.test.ts` and `tests/integrations/mcp/stated-rules-parity.test.ts`.

## One declaration, parsed input (`routeInput` / `crudInput` / `ActionDefinition.parse`)

`src/core/routeInput.ts` hands the handler the schema's OUTPUT (trimmed, defaulted) without a second schema: the slot goes through the pipeline above (AJV, OpenAPI, MCP), and a `preHandler` re-parses the SAME zod schema with `safeParse` and replaces `request.body|query|params` with the output. Zod is never imported at runtime (duck-typed `safeParse`), so it stays an optional peer. Failures throw `ValidationError` (400 `arc.validation_error`, `details[]`), the same wire as AJV. Actions parse through `withParsedInput` in `normalizeActionsToRouterConfig`, opt-in per action (`parse: true`). `routeInput(slots, { mapIssues })` / `crudInput({ mapIssues })` let a tagged zod issue choose its own error instead. Arc owns the action discriminator: `actionSchemaIR` (schemaIR.ts) drops a schema-declared `action` for the route body (top-level enum, per-branch `const`) and the MCP tool shape, and `withParsedInput` parses `{ ...data, action }` when the schema declares it, handing the handler the output without `action`.

**Wrapper misuse**: an action `schema` or a route slot shaped `{ body: X }` has no `type`/`properties`, reads as an empty schema in `normalizeSchemaIR`, and validates nothing. `defineResource/schemaDiagnostics.ts` flags it (`schema.slot_wrapper`; fatal under `strictSchemas` / `ARC_STRICT_SCHEMAS`).
