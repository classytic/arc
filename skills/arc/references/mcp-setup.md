# MCP: plugin setup and generated tools

Peer deps: `@modelcontextprotocol/server` ^2.4 and `@modelcontextprotocol/node` ^2.1.2, `zod`. Tests also use `@modelcontextprotocol/client`.

This page covers what arc adds on top of the SDK. For the SDK itself (`registerTool`, `title`, `annotations`, `outputSchema`, transports, clients) read the SDK's own skill, [mcp-typescript-sdk-skills](https://github.com/modelcontextprotocol/typescript-sdk/tree/main/skills/mcp-typescript-sdk-skills), and its [tools guide](https://github.com/modelcontextprotocol/typescript-sdk/blob/main/docs/servers/tools.md).

```typescript
import { mcpPlugin } from '@classytic/arc/mcp';
import { createApp, loadResources } from '@classytic/arc/factory';

const resources = await loadResources('./src/resources');
const app = await createApp({
  resources,
  plugins: async (f) => {
    await f.register(mcpPlugin, { resources, auth: false, expose: ['product', 'order'] });
  },
});
```

## Generated tools (per resource)

| Source | Tool name | Annotations |
|---|---|---|
| `list` | `{name}_list` | `readOnlyHint` |
| `get` | `{name}_get` | `readOnlyHint` |
| `create` | `{name}_create` | not destructive, not idempotent |
| `update`, `delete` | `{name}_update`, `{name}_delete` | `destructiveHint`, `idempotentHint` |
| `actions` | `{name}_{action}` (input: `id` + action schema) | `destructiveHint` |
| custom routes | `{name}_{operation or slug}` | by HTTP method: GET/HEAD read-only; PUT/DELETE destructive + idempotent; POST/PATCH destructive |
| `aggregations` | `{name}_aggregation_{aggregation}` | `readOnlyHint` |

Names read resource first, so one resource's tools sort together (`database_list`, `database_rotate_password`).
`defineResource({ mcp: { name: 'db' } })` renames the `{name}` segment; `mcp: { name: 'price_quote' }` on an action, route or aggregation names that one tool outright (no prefix added); `mcp.title` sets the display name clients show. A name outside `A-Z a-z 0-9 _ . -` (1-128) refuses the build (`mcp-invalid-tool-name`).

- CRUD hints are all explicit and include `openWorldHint: false`; an omitted hint means the cautious spec default.
- A CRUD op becomes a tool only when `permissions.<op>` is declared and the op is not left out of a `crud` allow-list.
- `crud: false` mounts no CRUD routes but keeps every permitted CRUD tool. For "no HTTP CRUD, only these tools", pair it with `overrides: { <resource>: { operations: ['list', 'get'] } }`.
- Tools run the same controller pipeline as REST: auth, tenant scope, permission policy, hooks, field masking, events.
- `list_*` accepts `page`, `limit`, `cursor` (keyset; `page` ignored when set), `sort`, `search`, `select`, `populate`, filters. `get_*` accepts `id`, `select`. `limit` max follows the resource `queryParser.maxLimit`.
- Mutating tools accept `_idempotencyKey` when an idempotency store is wired (register `idempotencyPlugin` before `mcpPlugin`). `idempotency.required` on a resource without a store throws at boot.
- Route/action tools: `mcp: false` hides, `mcp: { name, title, description, annotations }` customizes. `defineResource({ mcp: false })` removes the whole resource.
- `tools/list` is per caller: a tool whose gate definitely refuses this caller (the `callable` verdict in `arc://schemas/{name}`) is left out. A gate that reads the record or body is `conditional` and stays listed; every call still runs its gate.
- An action handler's `req.scope` is the `RequestScope` union on MCP as on HTTP, so `getOrgId(req.scope)` and the other accessors answer the same on both.
- `create_*` / `update_*` take the body REST takes: the resource's own `customSchemas.<op>.body` whole when it declares one, else the adapter's schema (list item types, nested objects) with `fieldRules` layered on it. A field with no rule is still offered; hide one with `overrides: { <resource>: { hideFields } }`. Without an adapter schema the typed `fieldRules` are the body (`type: 'array'` takes `items`)
- Input schemas keep `integer`, `minimum`/`maximum` (`min`/`max` in `fieldRules`), `pattern` and `default` (applied to actions, routes and create bodies, never to update or filters). A field with no `description` gets none. An invalid `pattern` refuses the build (`mcp-invalid-pattern`).

## McpPluginOptions

| Option | Default | Notes |
|---|---|---|
| `resources` | required | |
| `auth` | `false` | `false`, Better Auth instance, or `McpAuthResolver` (see mcp-auth.md) |
| `expose` | none | Default-deny allowlist of resource names. Preferred. `extraTools` are always registered |
| `exclude` | none | Default-allow blocklist. Mutually exclusive with `expose` (throws) |
| `prefix` | `/mcp` | Endpoint path |
| `serverName`, `serverVersion` | `arc-mcp`, `1.0.0` | |
| `instructions` | none | LLM guidance |
| `toolNamePrefix` | none | `'crm'` gives `crm_product_list` |
| `overrides` | none | Per-resource `McpResourceConfig` |
| `extraTools`, `extraPrompts` | none | Hand-written tools/prompts |
| `authCacheTtlMs` | 5000 | Auth-result cache; `0` disables |
| `dnsRebindingProtection` | on if `auth: false` | See below |

## Per-resource overrides

```typescript
await app.register(mcpPlugin, {
  resources,
  expose: ['job'],
  overrides: {
    job: {
      operations: ['list', 'get'],
      toolNamePrefix: 'db',                       // db_job_list
      names: { get: 'job_get_by_id' },
      hideFields: ['internalScore'],
      descriptions: {
        list: 'Browse jobs',
        get: ({ defaultDescription }) => `${defaultDescription} Prefer isActive: true.`,
      },
    },
  },
});
```

## Permissions

Resource `permissions` apply unchanged. A permission returning `allow({ policy })` scopes `list_*` by that policy; `deny('msg')` returns a tool error; boolean results work.

```typescript
import { allow, deny } from '@classytic/arc/permissions';
permissions: {
  list: (ctx) => ctx.user ? allow({ policy: { orgId: ctx.user.orgId } }) : deny('Auth required'),
  delete: () => deny('Read-only'),
}
```

## DNS rebinding protection

Validates `Host`/`Origin`. Default on when `auth: false` (localhost set), off when auth is configured.

```typescript
mcpPlugin({ resources, auth, dnsRebindingProtection: {} });                          // localhost + auth
mcpPlugin({ resources, dnsRebindingProtection: { allowedHosts: ['mcp.example.com'] } });
mcpPlugin({ resources, auth: false, dnsRebindingProtection: false });                // public
```

Absent `Origin` passes; present-but-unlisted is refused. `${prefix}/health` is exempt. Browser clients also need their origin in the app's `cors`.

## Protocol and endpoints

One endpoint speaks MCP **2026-07-28 and the 2025 revisions** (SDK `createMcpHandler`, stateless 2025 serving): fresh server per request, no sessions.

- `POST /mcp` serves both; auth runs on every request of either.
- `GET`/`DELETE /mcp` return 405 with `Allow: POST`.
- The SDK client's default is the 2025 handshake; `versionNegotiation: { mode: 'auto' }` (or a pin) lands on 2026-07-28. A list `structuredContent` reaches a 2025 client as `{ result: [...] }`.
- Every generated result carries `structuredContent` (errors: the `ErrorContract`). A custom route's `config.idempotency.required` demands `_idempotencyKey` on MCP too.
- `ctx.log` writes to `fastify.log` tagged `{ mcpTool }`, never to the client.
- `GET /mcp/health` returns `{ status, protocolVersion }`; with valid auth (or `auth: false`) it also returns `tools`, `resources`, `toolNames`.
- Resources `arc://schemas` and `arc://schemas/{name}` expose resource schemas to agents.
- Multiple endpoints: register `mcpPlugin` repeatedly with different `resources` and `prefix`.

## Tool-name collisions

`createMcpServer` resolves duplicates before the SDK sees them. A preset tool vs a user tool: the preset is renamed (`softdelete_restore_post`). Any other duplicate throws `ArcError` code `arc.mcp.tool_name_collision` naming both `source` labels. `resolveToolCollisions(tools)` is exported for tests.

## Scaffold

`arc generate resource order --mcp` or `arc generate mcp analytics` creates `<name>.mcp.ts`; pass its tools via `extraTools`.
