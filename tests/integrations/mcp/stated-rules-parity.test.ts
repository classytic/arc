/**
 * An assistant's call is held to the rules HTTP holds a request to: every rule a zod slot states,
 * `routeInput` / `parse: true` included, and the body a create / update declares.
 */

import { describe, expect, it } from "vitest";
import { z } from "zod";
import { defineResource } from "../../../src/core/defineResource.js";
import { crudInput, routeInput } from "../../../src/core/routeInput.js";
import { resourceToTools } from "../../../src/integrations/mcp/resourceToTools.js";
import type { ToolDefinition } from "../../../src/integrations/mcp/types.js";
import { allowPublic, requireRoles } from "../../../src/permissions/index.js";

const permissions = {
  list: allowPublic(),
  get: allowPublic(),
  create: allowPublic(),
  update: allowPublic(),
  delete: allowPublic(),
};

function setup(extra: Record<string, unknown>) {
  const stored: Record<string, unknown>[] = [];
  const properties = { title: { type: "string" }, state: { type: "string" } };
  const resource = defineResource({
    name: "note",
    adapter: {
      type: "mock",
      name: "mock",
      generateSchemas: () => ({
        createBody: { type: "object", properties, required: ["title", "state"] },
        updateBody: { type: "object", properties },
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
    },
    permissions,
    tenantField: false,
    ...extra,
  } as never);
  const tools = new Map(resourceToTools(resource).map((t) => [t.name, t]));
  const call = async (name: string, input: Record<string, unknown>) => {
    const tool = tools.get(name) as ToolDefinition;
    if (!tool) throw new Error(`no tool ${name}: ${[...tools.keys()].join(", ")}`);
    const result = await tool.handler(input, { session: null } as never);
    const text = (result.content[0] as { text: string }).text;
    return { isError: result.isError === true, body: JSON.parse(text) };
  };
  return { tools, call, stored };
}

const blank = z.string().trim().min(1);

function inputJson(tool: ToolDefinition | undefined) {
  const schema = tool?.inputSchema as z.ZodType | z.ZodRawShape;
  const whole = "~standard" in schema ? (schema as z.ZodType) : z.object(schema as z.ZodRawShape);
  return z.toJSONSchema(whole, { io: "input" }) as {
    properties: Record<string, unknown>;
    required?: string[];
    additionalProperties?: boolean;
  };
}

describe("create and update tools", () => {
  it("advertise the declared body, not the stored model", () => {
    const { tools } = setup({
      customSchemas: {
        create: { body: z.strictObject({ title: blank, tag: z.string().optional() }) },
        update: { body: z.object({ title: blank.optional() }) },
      },
    });
    const create = inputJson(tools.get("note_create"));
    expect(Object.keys(create.properties).sort()).toEqual(["tag", "title"]);
    expect(create.required).toEqual(["title"]);
    expect(create.additionalProperties).toBe(false);
    expect(Object.keys(inputJson(tools.get("note_update")).properties).sort()).toEqual([
      "id",
      "title",
    ]);
  });

  it("keep the generated body where none is declared", () => {
    const { tools } = setup({ customSchemas: { update: { body: z.object({ title: blank }) } } });
    expect(Object.keys(inputJson(tools.get("note_create")).properties).sort()).toEqual([
      "state",
      "title",
    ]);
  });

  it("refuse what the declared body refuses and store what the caller sent", async () => {
    const { call, stored } = setup({
      customSchemas: {
        create: { body: z.object({ title: blank }) },
        update: { body: z.object({ title: z.string() }).refine((v) => v.title !== "admin") },
      },
    });
    const bad = await call("note_create", { title: "  " });
    expect(bad.isError).toBe(true);
    expect(bad.body).toMatchObject({ code: "arc.validation_error", status: 400 });
    expect((await call("note_update", { id: "1", title: "admin" })).isError).toBe(true);
    expect(stored).toEqual([]);
    expect((await call("note_create", { title: " a " })).isError).toBe(false);
    expect(stored[0]?.title).toBe(" a ");
  });

  it("store the parsed body with parse: true", async () => {
    const { call, stored } = setup({
      ...crudInput({ create: z.object({ title: blank }), parse: true }),
    });
    expect((await call("note_create", { title: "  " })).isError).toBe(true);
    await call("note_create", { title: " a " });
    expect(stored.map((s) => s.title)).toEqual(["a"]);
  });

  it("answer a caller who may not write with the refusal, not with the rules", async () => {
    const { call } = setup({
      permissions: { ...permissions, create: requireRoles(["admin"]) },
      customSchemas: { create: { body: z.object({ title: blank }) } },
    });
    expect((await call("note_create", { title: " " })).body.code).not.toBe("arc.validation_error");
  });
});

describe("action tools", () => {
  it("run the schema's rules, and parse with parse: true", async () => {
    const seen: unknown[] = [];
    const handler = async (_id: string, data: unknown) => {
      seen.push(data);
      return { ok: true };
    };
    const schema = z.strictObject({ reason: blank });
    const { call } = setup({
      actions: {
        void: { permissions: allowPublic(), schema, handler },
        close: { permissions: allowPublic(), schema, parse: true, handler },
      },
    });
    for (const name of ["note_void", "note_close"]) {
      const bad = await call(name, { id: "1", reason: " " });
      expect(bad.body, name).toMatchObject({ code: "arc.validation_error" });
    }
    await call("note_void", { id: "1", reason: " a " });
    await call("note_close", { id: "1", reason: " a " });
    expect(seen).toEqual([{ reason: " a " }, { reason: "a" }]);
  });
});

describe("custom route tools", () => {
  const window = z
    .strictObject({ from_gte: z.string().optional(), to: z.string().optional() })
    .refine((q) => !q.from_gte === !q.to, "send both or neither");
  const echo = async (ctx: { body: unknown; query: unknown; params: unknown }) => ({
    data: { body: ctx.body, query: ctx.query, params: ctx.params },
  });

  it("run a body's and a query's rules", async () => {
    const { call } = setup({
      routes: [
        {
          method: "POST",
          path: "/reopen",
          operation: "reopen",
          permissions: allowPublic(),
          schema: { body: z.object({ reason: blank }) },
          handler: echo,
        },
        {
          method: "GET",
          path: "/report",
          operation: "report",
          permissions: allowPublic(),
          schema: { querystring: window },
          handler: echo,
        },
      ],
    });
    expect((await call("note_reopen", { reason: " " })).body.code).toBe("arc.validation_error");
    expect((await call("note_reopen", { reason: " a " })).body.body).toEqual({ reason: " a " });
    expect((await call("note_report", { to: "b" })).body.code).toBe("arc.validation_error");
    const both = await call("note_report", { from_gte: "a", to: "b" });
    expect(both.body.query).toEqual({ from_gte: "a", to: "b" });
  });

  it("give the handler routeInput's output, body and query each in its place", async () => {
    const { call } = setup({
      routes: [
        {
          method: "POST",
          path: "/:id/send",
          operation: "send",
          permissions: allowPublic(),
          ...routeInput({
            body: z.strictObject({ text: blank, tone: z.string().default("plain") }),
            querystring: z.strictObject({ dry: z.coerce.boolean().default(false) }),
          }),
          handler: echo,
        },
      ],
    });
    expect((await call("note_send", { id: "1", text: " " })).body.code).toBe(
      "arc.validation_error",
    );
    expect((await call("note_send", { id: "1", text: " hi ", dry: true })).body).toEqual({
      body: { text: "hi", tone: "plain" },
      query: { dry: true },
      params: { id: "1" },
    });
  });

  it("give a DELETE route the body it declares", async () => {
    const { call } = setup({
      routes: [
        {
          method: "DELETE",
          path: "/:id/hard",
          operation: "hard_delete",
          permissions: allowPublic(),
          schema: { body: z.object({ reason: blank }) },
          handler: echo,
        },
      ],
    });
    expect((await call("note_hard_delete", { id: "1", reason: " " })).isError).toBe(true);
    expect((await call("note_hard_delete", { id: "1", reason: "x" })).body.body).toEqual({
      reason: "x",
    });
  });

  it("run the rules of a route bridged by its own mcpHandler", async () => {
    let calls = 0;
    const { call } = setup({
      routes: [
        {
          method: "POST",
          path: "/raw",
          operation: "raw",
          permissions: allowPublic(),
          ...routeInput({ body: z.object({ reason: blank }) }),
          rawHandler: async () => ({}),
          mcpHandler: async () => {
            calls += 1;
            return { content: [{ type: "text", text: "{}" }] };
          },
        },
      ],
    });
    expect((await call("note_raw", { reason: " " })).isError).toBe(true);
    expect((await call("note_raw", { reason: "a" })).isError).toBe(false);
    expect(calls).toBe(1);
  });
});

describe("a rule on a trimmed value", () => {
  it("judges the trimmed value on every kind of tool", async () => {
    const schema = z.strictObject({ title: z.string().trim().min(3).max(5) });
    const { tools, call } = setup({
      customSchemas: { create: { body: schema } },
      actions: {
        go: { permissions: allowPublic(), schema, handler: async () => ({ ok: true }) },
      },
      routes: [
        {
          method: "POST",
          path: "/quick",
          operation: "quick",
          permissions: allowPublic(),
          schema: { body: schema },
          handler: async () => ({ data: { ok: true } }),
        },
      ],
    });
    const names = [...tools.keys()].filter((name) => /create|go|quick/.test(name));
    expect(names).toHaveLength(3);
    for (const name of names) {
      const tool = tools.get(name);
      const id = "id" in inputJson(tool).properties ? { id: "1" } : {};
      // The SDK validates with `inputSchema` before the handler sees the call.
      const declared = tool?.inputSchema as z.ZodType | z.ZodRawShape;
      const input =
        "~standard" in declared ? (declared as z.ZodType) : z.object(declared as z.ZodRawShape);
      expect(input.safeParse({ ...id, title: "  five5  " }).success, name).toBe(true);
      expect((await call(name, { ...id, title: "  five5  " })).isError, name).toBe(false);
      expect((await call(name, { ...id, title: "  toolong  " })).isError, name).toBe(true);
    }
  });
});
