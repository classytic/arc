# Validation: declare a zod schema once

Zod v4 is accepted in every schema slot. Arc converts it once at registration (`draft-7` for AJV, `openapi-3.0` for docs); plain JSON Schema passes through. Zod stays an optional peer.

## Slots

| Where | Slot | Direction |
|---|---|---|
| `routes[].schema` | `body`, `querystring`, `params`, `headers` | input |
| `routes[].schema.response` | `{ 200: schema }` | output |
| `customSchemas.{list,get,create,update,delete}` | same parts, replaces the generated part wholesale | input / output |
| `actions.<name>.schema` | the body schema itself | input |
| `openApiSchemas` | docs only (`createBody`, `updateBody`, `listQuery`, ...) | input |

Input direction keeps `.default()` optional on the wire and keeps `.transform()` representable. A plain `z.object()` strips unknown keys, so it does not emit `additionalProperties: false` on input; use `z.strictObject()` to reject them. A `z.object` response doubles as a field-stripping contract. `.meta({ description, examples })` flows into OpenAPI and MCP.

## Every stated rule runs

JSON Schema has no form for `.trim()`, `.refine()`, `.superRefine()`, `.transform()` or a code-only format. When a zod slot states one, at any depth, arc also runs the zod schema itself: after AJV, before any `preHandler` or middleware, on routes, CRUD, actions and the matching MCP tools. A failure is the same `400 arc.validation_error`. Async refinements are awaited. Lengths and patterns after a `.trim()` or `.toLowerCase()` judge the changed value.

This is a CHECK: the handler still reads what the caller sent (`"  a  "` untrimmed, no nested default), so a default never lands in a PATCH. To read the zod OUTPUT use `routeInput` / `parse: true` below; such a slot runs once, there. A handler that parses its own body to throw its own code now sees only valid input: give the schema that code with `mapIssues`.

Not judged here: a body the route parses itself (multipart; put `routeInput(...).preHandler` after the parser), and a plain JSON Schema slot (AJV says it all).

## routeInput: parsed handler input

`routeInput` adds a `preHandler` that runs the zod schema and replaces `request.body|query|params` with its OUTPUT.

```typescript
import { parsed, routeInput } from '@classytic/arc/core';
import { allowPublic } from '@classytic/arc/permissions';
import { z } from 'zod';

const createNote = z.object({ title: z.string().trim().min(2), tags: z.array(z.string()).default([]) });
const listQuery = z.object({ limit: z.coerce.number().int().min(1).default(20) });

routes: [{
  method: 'POST', path: '/notes', permissions: allowPublic(),
  ...routeInput({ body: createNote, querystring: listQuery, response: { 200: z.object({ id: z.string() }) } }),
  rawHandler: async (req, reply) => {
    const body = parsed(createNote, req.body);   // typed z.output, trimmed, defaulted
    return reply.send({ id: await notes.create(body) });
  },
}]
```

- A failed parse is `400 arc.validation_error` with `details[]` (`path`, `message`), the same wire as an AJV failure.
- A plain JSON Schema slot is AJV-only (no preHandler is added for it).
- AJV coerces querystring, params and headers only. JSON bodies are validated as sent (`"5"` for a number is a 400; `false` under `anyOf [number, boolean]` stays `false`). `createApp({ ajv: { coerceBody: true } })` opts back in.
- `parsed(schema, value)` is a typing helper: it does not parse again.
- `headers` and `response` are schema-only.

## CRUD verbs: crudInput

```typescript
import { crudInput } from '@classytic/arc/core';

defineResource({
  name: 'course', adapter,
  ...crudInput({ create: courseCreate, update: courseUpdate, parse: true }),
});
```

Returns `customSchemas` (what AJV enforces) and `openApiSchemas` (what docs show, instead of the stored model). `parse: true` also returns `middlewares.create|update` that hand the repository the zod output; merge it with your own `middlewares` instead of overwriting.

## Actions

```typescript
import { defineAction, noPayloadSchema } from '@classytic/arc/core';

actions: {
  close: defineAction({
    schema: z.object({ note: z.string().trim().min(2) }),
    parse: true,                 // handler's data is the zod output; default false = what the caller sent
    permissions: requireRoles(['admin']),
    handler: async (id, data) => tickets.close(id, data.note),
  }),
  touch: { schema: noPayloadSchema, permissions: requireAuth(), handler: async (id) => touch(id) },
}
```

`noPayloadSchema` is plain JSON Schema (`additionalProperties: false`): any stray field is a 400.

Arc owns `action`: `data` never carries it. A schema may still declare it (a contracts union branch, `z.strictObject({ action: z.literal('close'), ... })`): arc keeps its own discriminator for AJV, OpenAPI and MCP, and `parse: true` parses with `action` put back, then drops it from `data`.

## The wrapper pitfall

An action's `schema` IS the body schema. `schema: { body: X }` has no `type` or `properties`, arc reads it as empty, and the action accepts anything with no error.

```typescript
schema: { body: z.object({ note: z.string() }) }   // WRONG: validates nothing
schema: z.object({ note: z.string() })             // right
```

`defineResource()` records a `schema.slot_wrapper` diagnostic (logged at registration) for this shape in action schemas and in route or `customSchemas` slots (`body: { body: X }`). Make it fatal: `strictSchemas: true` on the resource or `ARC_STRICT_SCHEMAS=true`.

## Other rules

- `customSchemas` parts replace generated parts; untouched parts keep auto-generation. Model-required fields the server fills: `schemaOptions.fieldRules: { f: { systemManaged: true } }`.
- Unconvertible zod in a validation slot (`z.date()`, `z.bigint()`, custom checks) fails boot: use the wire form (`z.iso.datetime()`, `z.string()`) and convert in the handler.
- Your own error code for a refinement: tag the issue (`ctx.addIssue({ ..., params: { code } })`) and pass `routeInput(slots, { mapIssues })` / `crudInput({ ..., mapIssues })`, returning an `ArcError` (or `undefined` for the default 400).
- A thrown raw `ZodError` from your own `.parse()` is not mapped to a 400 by arc; use `routeInput` or throw `ValidationError`.
