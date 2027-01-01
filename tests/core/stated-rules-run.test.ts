/**
 * Every rule a zod slot states runs, whether or not JSON Schema can express it: a trim before a
 * length, a refinement, a transform. A slot arc does not parse is CHECKED only: the handler still
 * reads what the caller sent, so a default never lands in a PATCH.
 */

import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { defineResource } from "../../src/core/defineResource.js";
import { statesCodeRule } from "../../src/core/inputRules.js";
import { crudInput, routeInput } from "../../src/core/routeInput.js";
import { createApp } from "../../src/factory/createApp.js";
import { allowPublic } from "../../src/permissions/index.js";
import { multiTenantPreset } from "../../src/presets/multiTenant.js";
import { ArcError } from "../../src/utils/errors.js";
import { convertRouteSchema } from "../../src/utils/schemaConverter.js";

let app: FastifyInstance | undefined;
let stored: Record<string, unknown>[] = [];
afterEach(async () => {
  await app?.close();
  app = undefined;
  stored = [];
});

const adapter = () =>
  ({
    type: "mock",
    name: "mock",
    generateSchemas: () => ({
      listQuery: {
        type: "object",
        properties: { page: { type: "integer" }, limit: { type: "integer" } },
      },
    }),
    repository: {
      create: async (data: Record<string, unknown>) => {
        stored.push(data);
        return { _id: "1", ...data };
      },
      update: async (_id: string, data: Record<string, unknown>) => {
        stored.push(data);
        return { _id: "1", ...data };
      },
      getAll: async () => ({ data: [], total: 0 }),
      getById: async () => ({ _id: "1" }),
      getOne: async () => ({ _id: "1" }),
    },
  }) as never;

const permissions = {
  list: allowPublic(),
  get: allowPublic(),
  create: allowPublic(),
  update: allowPublic(),
  delete: allowPublic(),
};

/** Every request comes from this member of branch `org-a`. */
const member = async (server: FastifyInstance) => {
  server.addHook("onRequest", async (request) => {
    request.scope = {
      kind: "member",
      userId: "u1",
      userRoles: [],
      organizationId: "org-a",
      orgRoles: [],
    };
  });
};

async function boot(extra: Record<string, unknown>, plugins?: typeof member) {
  const resource = defineResource({
    name: "note",
    adapter: adapter(),
    permissions,
    tenantField: false,
    ...extra,
  } as never);
  app = await createApp({
    logger: false,
    preset: "testing",
    auth: false,
    resources: [resource],
    ...(plugins ? { plugins } : {}),
  });
  return app;
}

const reason = z.strictObject({
  reason: z.string().trim().min(1),
  tone: z.string().default("plain"),
});
const window = z
  .object({ from: z.string().optional(), to: z.string().optional() })
  .refine((q) => (q.from === undefined) === (q.to === undefined), "send both or neither");

describe("a custom route", () => {
  const routes = [
    {
      method: "POST",
      path: "/reopen",
      permissions: allowPublic(),
      schema: { body: reason },
      handler: async (ctx: { body: unknown }) => ({ data: { got: ctx.body } }),
    },
    {
      method: "GET",
      path: "/report",
      permissions: allowPublic(),
      schema: { querystring: window },
      rawHandler: async (_req: unknown, reply: { send(v: unknown): unknown }) =>
        reply.send({ ok: true }),
    },
  ];

  it("refuses blank required text as a 400 naming the field", async () => {
    await boot({ routes });
    const res = await app?.inject({
      method: "POST",
      url: "/notes/reopen",
      payload: { reason: "   " },
    });
    expect(res?.statusCode).toBe(400);
    expect(res?.json().code).toBe("arc.validation_error");
    expect(res?.json().details).toEqual([expect.objectContaining({ path: "reason" })]);
  });

  it("hands the handler what the caller sent, not the parsed value", async () => {
    await boot({ routes });
    const res = await app?.inject({
      method: "POST",
      url: "/notes/reopen",
      payload: { reason: "  late  " },
    });
    expect(res?.statusCode).toBe(200);
    expect(res?.json().got.reason).toBe("  late  ");
  });

  it("refuses a query its refinement refuses, on a rawHandler too", async () => {
    await boot({ routes });
    const half = await app?.inject({ method: "GET", url: "/notes/report?from=2026-01-01" });
    expect(half?.statusCode).toBe(400);
    const both = await app?.inject({ method: "GET", url: "/notes/report?from=a&to=b" });
    expect(both?.statusCode).toBe(200);
  });

  it("awaits an async refinement, parsed or not", async () => {
    const body = z.object({ code: z.string().refine(async (v) => v !== "taken", "taken") });
    const handler = async () => ({ data: { ok: true } });
    await boot({
      routes: [
        { method: "POST", path: "/a", permissions: allowPublic(), schema: { body }, handler },
        {
          method: "POST",
          path: "/b",
          permissions: allowPublic(),
          ...routeInput({ body }),
          handler,
        },
      ],
    });
    for (const path of ["a", "b"]) {
      const url = `/notes/${path}`;
      const bad = await app?.inject({ method: "POST", url, payload: { code: "taken" } });
      expect(bad?.statusCode, path).toBe(400);
      const ok = await app?.inject({ method: "POST", url, payload: { code: "free" } });
      expect(ok?.statusCode, path).toBe(200);
    }
  });

  it("leaves a slot routeInput parses to it: run once, its own error kept", async () => {
    let runs = 0;
    const body = z.object({ n: z.string() }).refine((v) => {
      runs += 1;
      return v.n !== "bad";
    }, "bad");
    await boot({
      routes: [
        {
          method: "POST",
          path: "/once",
          permissions: allowPublic(),
          ...routeInput(
            { body },
            {
              mapIssues: () => new ArcError("no", { code: "notes.refused", statusCode: 422 }),
            },
          ),
          handler: async () => ({ data: { ok: true } }),
        },
      ],
    });
    const url = "/notes/once";
    expect((await app?.inject({ method: "POST", url, payload: { n: "x" } }))?.statusCode).toBe(200);
    expect(runs).toBe(1);
    const bad = await app?.inject({ method: "POST", url, payload: { n: "bad" } });
    expect(bad?.statusCode).toBe(422);
    expect(bad?.json().code).toBe("notes.refused");
  });
});

describe("create, update and list", () => {
  const create = z.object({ title: z.string().trim().min(1) });
  const update = z
    .object({ title: z.string().optional(), status: z.string().default("draft").optional() })
    .refine((v) => v.title !== "admin", "reserved");

  it("refuses what the declared body refuses", async () => {
    await boot({ customSchemas: { create: { body: create }, update: { body: update } } });
    const made = await app?.inject({ method: "POST", url: "/notes", payload: { title: "  " } });
    expect(made?.statusCode).toBe(400);
    const changed = await app?.inject({
      method: "PATCH",
      url: "/notes/1",
      payload: { title: "admin" },
    });
    expect(changed?.statusCode).toBe(400);
    expect(stored).toEqual([]);
  });

  it("does not write what the check parsed", async () => {
    await boot({ customSchemas: { create: { body: create } } });
    const res = await app?.inject({ method: "POST", url: "/notes", payload: { title: " a " } });
    expect(res?.statusCode).toBe(201);
    expect(stored[0]?.title).toBe(" a ");
  });

  it("judges the body the caller sent, before a middleware writes into it", async () => {
    await boot({
      customSchemas: { create: { body: z.strictObject({ title: z.string().trim().min(1) }) } },
      middlewares: {
        create: [
          async (req: { body: Record<string, unknown> }) => {
            req.body.ownerId = "u1";
          },
        ],
      },
    });
    const res = await app?.inject({ method: "POST", url: "/notes", payload: { title: "a" } });
    expect(res?.statusCode).toBe(201);
  });

  it("judges a list query beside the parser's own keys", async () => {
    await boot({
      customSchemas: {
        list: {
          querystring: z
            .strictObject({ from: z.string().optional(), to: z.string().optional() })
            .refine((q) => !q.from === !q.to, "send both or neither"),
        },
      },
    });
    expect((await app?.inject({ method: "GET", url: "/notes?from=a" }))?.statusCode).toBe(400);
    const ok = await app?.inject({ method: "GET", url: "/notes?from=a&to=b&page=1&limit=5" });
    expect(ok?.statusCode).toBe(200);
  });

  it("parses once with crudInput({ parse: true })", async () => {
    let runs = 0;
    const body = create.refine(() => {
      runs += 1;
      return true;
    });
    await boot({ ...crudInput({ create: body, parse: true }) });
    const res = await app?.inject({ method: "POST", url: "/notes", payload: { title: " a " } });
    expect(res?.statusCode).toBe(201);
    expect(stored[0]?.title).toBe("a");
    expect(runs).toBe(1);
  });
});

describe("under a tenant preset, which writes the branch into the body", () => {
  const body = z.strictObject({ title: z.string().trim().min(1) });
  const tenanted = async (extra: Record<string, unknown>) => {
    await boot(
      {
        tenantField: "organizationId",
        presets: [multiTenantPreset({ tenantField: "organizationId" })],
        ...extra,
      },
      member,
    );
    const send = (method: "POST" | "PATCH", url: string, payload: Record<string, unknown>) =>
      app?.inject({ method, url, payload });
    return send;
  };

  it.each([
    ["checked", false],
    ["parsed", true],
  ])("judges what the caller sent and still stores the branch (%s)", async (_how, parse) => {
    const send = await tenanted(crudInput({ create: body, update: body, parse }));
    const made = await send("POST", "/notes", { title: " a " });
    expect(made?.json()).not.toHaveProperty("details");
    expect(made?.statusCode).toBe(201);
    expect(stored[0]).toEqual({ title: parse ? "a" : " a ", organizationId: "org-a" });
    expect((await send("PATCH", "/notes/1", { title: "b" }))?.statusCode).toBe(200);
  });

  it.each([
    ["checked", (): Record<string, unknown> => ({ schema: { body } })],
    ["parsed", (): Record<string, unknown> => routeInput({ body })],
  ])("holds on a custom route (%s)", async (_how, slots) => {
    const send = await tenanted({
      routes: [
        {
          method: "POST",
          path: "/quick",
          permissions: allowPublic(),
          tenantScope: true,
          ...slots(),
          handler: async (ctx: { body: unknown }) => ({ data: ctx.body }),
        },
      ],
    });
    expect((await send("POST", "/notes/quick", { title: "a" }))?.statusCode).toBe(200);
  });

  it("refuses a branch the caller put in a body that does not take one", async () => {
    const send = await tenanted(crudInput({ create: body }));
    const res = await send("POST", "/notes", { title: "a", organizationId: "org-b" });
    expect(res?.statusCode).toBe(400);
    expect(stored).toEqual([]);
  });
});

describe("an action", () => {
  it("refuses what its schema refuses and passes the caller's own data", async () => {
    const seen: unknown[] = [];
    await boot({
      actions: {
        void: {
          permissions: allowPublic(),
          schema: reason,
          handler: async (_id: string, data: unknown) => {
            seen.push(data);
            return { ok: true };
          },
        },
        close: {
          permissions: allowPublic(),
          schema: z
            .strictObject({ action: z.literal("close"), note: z.string().trim().min(1) })
            .refine((v) => v.action === "close"),
          handler: async (_id: string, data: unknown) => {
            seen.push(data);
            return { ok: true };
          },
        },
      },
    });
    const act = (payload: Record<string, unknown>) =>
      app?.inject({ method: "POST", url: "/notes/1/action", payload });
    expect((await act({ action: "void", reason: " " }))?.statusCode).toBe(400);
    expect((await act({ action: "close", note: " " }))?.statusCode).toBe(400);
    expect(seen).toEqual([]);
    expect((await act({ action: "void", reason: " late " }))?.statusCode).toBe(200);
    expect((await act({ action: "close", note: "x" }))?.statusCode).toBe(200);
    expect(seen[0]).toMatchObject({ reason: " late " });
    expect(seen[1]).toEqual({ note: "x" });
  });
});

describe("a rule on a trimmed or lower-cased value", () => {
  const padded = z.strictObject({
    title: z.string().trim().min(3).max(5),
    email: z.string().trim().toLowerCase().pipe(z.email()).optional(),
    contact: z.string().trim().email().optional(),
    slug: z
      .string()
      .toLowerCase()
      .regex(/^[a-z]+$/)
      .regex(/^a/)
      .optional(),
    tags: z.array(z.string().trim().max(2)).optional(),
  });
  const fits = { title: "  five5  ", contact: " a@b.co ", slug: "ABC", tags: [" ab "] };
  const refused = [
    { title: "  toolong  " },
    { title: "  a  " },
    { ...fits, contact: " nope " },
    { ...fits, slug: "BCD" },
    { ...fits, tags: [" abc "] },
  ];

  const surfaces = {
    route: {
      extra: {
        routes: [
          {
            method: "POST",
            path: "/go",
            permissions: allowPublic(),
            schema: { body: padded },
            handler: async () => ({ data: { ok: true } }),
          },
        ],
      },
      url: "/notes/go",
      wrap: (v: object) => v,
    },
    create: {
      extra: { customSchemas: { create: { body: padded } } },
      url: "/notes",
      wrap: (v: object) => v,
    },
    action: {
      extra: {
        actions: {
          go: { permissions: allowPublic(), schema: padded, handler: async () => ({ ok: true }) },
        },
      },
      url: "/notes/1/action",
      wrap: (v: object) => ({ action: "go", ...v }),
    },
  };

  it.each(Object.entries(surfaces))(
    "judges the changed value, not the raw one (%s)",
    async (_n, s) => {
      await boot(s.extra);
      const send = (v: object) => app?.inject({ method: "POST", url: s.url, payload: s.wrap(v) });
      const ok = await send(fits);
      expect(ok?.json()).not.toHaveProperty("details");
      expect(ok?.statusCode).toBeLessThan(300);
      for (const body of refused) expect((await send(body))?.statusCode).toBe(400);
    },
  );

  it("still refuses on a header, which zod does not judge", async () => {
    await boot({
      routes: [
        {
          method: "GET",
          path: "/h",
          permissions: allowPublic(),
          schema: { headers: z.object({ "x-code": z.string().trim().max(3) }) },
          handler: async () => ({ data: { ok: true } }),
        },
      ],
    });
    const send = (code: string) =>
      app?.inject({ method: "GET", url: "/notes/h", headers: { "x-code": code } });
    expect((await send("abc"))?.statusCode).toBe(200);
    expect((await send("abcd"))?.statusCode).toBe(400);
  });

  it("stays in the OpenAPI document", () => {
    const body = convertRouteSchema({ body: padded }, "openapi-3.0").body;
    expect(body).toMatchObject({ properties: { title: { minLength: 3, maxLength: 5 } } });
  });
});

describe("statesCodeRule", () => {
  const rule = z.string().trim().min(1);
  it.each([
    ["trim", rule],
    ["refine", z.object({}).refine(() => true)],
    ["superRefine", z.object({}).superRefine(() => {})],
    ["transform", z.string().transform(Number)],
    ["custom", z.custom(() => true)],
    ["url with a protocol", z.url({ protocol: /^https$/ })],
    ["object", z.object({ a: rule })],
    ["array", z.array(rule)],
    ["optional", rule.optional()],
    ["nullable default", rule.nullable().default("x")],
    ["record", z.record(z.string(), rule)],
    ["union", z.union([z.number(), rule])],
    ["discriminated union", z.discriminatedUnion("k", [z.object({ k: z.literal("a"), v: rule })])],
    ["intersection", z.intersection(z.object({ a: z.string() }), z.object({ b: rule }))],
    ["tuple", z.tuple([z.number(), rule])],
    ["tuple rest", z.tuple([z.number()], rule)],
    ["catchall", z.object({}).catchall(rule)],
    ["lazy", z.lazy(() => rule)],
    ["extended", z.object({ a: rule }).extend({ b: z.string() })],
  ])("finds one in %s", (_name, schema) => {
    expect(statesCodeRule(schema)).toBe(true);
  });

  it("is false when JSON Schema says it all, and ends on a recursive schema", () => {
    interface Tree {
      name: string;
      children: Tree[];
    }
    const tree: z.ZodType<Tree> = z.object({
      name: z.string().min(1).max(5),
      children: z.lazy(() => z.array(tree)),
    });
    expect(statesCodeRule(tree)).toBe(false);
    expect(statesCodeRule(z.strictObject({ e: z.email(), n: z.int().min(1) }))).toBe(false);
    expect(statesCodeRule({ type: "object" })).toBe(false);
    expect(statesCodeRule(undefined)).toBe(false);
  });
});
