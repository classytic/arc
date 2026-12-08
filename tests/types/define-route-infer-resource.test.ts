/**
 * Types flow from the declaration: `defineRoute` types the handler's `ctx` from the route's
 * schema slots, and `InferResource` derives name, path, document, create/update and action
 * inputs from a `defineResource` result.
 */

import type { DataAdapter } from "@classytic/repo-core/adapter";
import { describe, expect, expectTypeOf, it } from "vitest";
import { z } from "zod";
import { defineAction } from "../../src/core/defineAction.js";
import { defineResource } from "../../src/core/defineResource.js";
import { defineRoute, type InferResource, type ResourcePath } from "../../src/core/index.js";
import { type CrudInput, crudInput, routeInput } from "../../src/core/routeInput.js";
import { allowPublic, requireAuth } from "../../src/permissions/index.js";
import type { RouteDefinition } from "../../src/types/index.js";

interface Invoice {
  _id: string;
  number: string;
  total: number;
}

declare const adapter: DataAdapter<Invoice>;

const CreateInvoice = z.strictObject({ number: z.string(), total: z.number().default(0) });
const VoidInvoice = z.strictObject({ reason: z.string().trim() });
const Search = z.strictObject({ q: z.string() });

describe("defineRoute", () => {
  it("returns its argument unchanged", () => {
    const route = {
      method: "GET" as const,
      path: "/ping",
      permissions: allowPublic(),
      handler: async () => ({ data: "pong" }),
    };
    expect(defineRoute(route)).toBe(route);
  });

  it("types ctx.body, ctx.query and ctx.params from routeInput slots", () => {
    const route = defineRoute({
      method: "POST",
      path: "/:id/notes",
      permissions: requireAuth(),
      ...routeInput({
        body: z.strictObject({ text: z.string(), pinned: z.boolean().default(false) }),
        querystring: z.strictObject({ page: z.coerce.number() }),
        params: z.strictObject({ id: z.string() }),
      }),
      handler: async (ctx) => {
        expectTypeOf(ctx.body).toEqualTypeOf<{ text: string; pinned: boolean }>();
        expectTypeOf(ctx.query).toEqualTypeOf<{ page: number }>();
        expectTypeOf(ctx.params).toEqualTypeOf<{ id: string }>();
        // @ts-expect-error -- `txt` is not in the body schema
        void ctx.body.txt;
        return { data: ctx.body.text };
      },
    });
    expectTypeOf(route).toEqualTypeOf<RouteDefinition>();
  });

  it("falls back to the untyped context when a slot is absent or plain JSON Schema", () => {
    defineRoute({
      method: "POST",
      path: "/raw-schema",
      permissions: requireAuth(),
      schema: { body: { type: "object" } },
      handler: async (ctx) => {
        expectTypeOf(ctx.body).toEqualTypeOf<unknown>();
        expectTypeOf(ctx.params).toEqualTypeOf<Record<string, string>>();
        expectTypeOf(ctx.query).toEqualTypeOf<Record<string, unknown>>();
        return { data: null };
      },
    });
  });

  it("fits a resource's routes array", () => {
    const notes = defineRoute({
      method: "GET",
      path: "/notes",
      permissions: requireAuth(),
      ...routeInput({ querystring: Search }),
      handler: async (ctx) => ({ data: ctx.query.q }),
    });
    const routes: RouteDefinition[] = [notes];
    expect(routes).toHaveLength(1);
  });

  it("refuses rawHandler and a string handler", () => {
    defineRoute({
      method: "GET",
      path: "/raw",
      permissions: requireAuth(),
      handler: async () => ({ data: null }),
      // @ts-expect-error -- a raw route is declared without defineRoute
      rawHandler: async () => undefined,
    });
    defineRoute({
      method: "GET",
      path: "/string",
      permissions: requireAuth(),
      // @ts-expect-error -- a string handler is not a function handler
      handler: "list",
    });
  });
});

describe("InferResource", () => {
  const build = () =>
    defineResource({
      name: "invoice",
      adapter,
      permissions: { list: requireAuth(), create: requireAuth() },
      customSchemas: { create: { body: CreateInvoice } },
      actions: {
        void: defineAction({ schema: VoidInvoice, handler: async () => null }),
        search: { id: false, schema: Search, handler: async () => [] },
        archive: async () => null,
      },
    });
  type Invoices = InferResource<ReturnType<typeof build>>;

  it("derives name, path and the document", () => {
    expectTypeOf<Invoices["name"]>().toEqualTypeOf<"invoice">();
    expectTypeOf<Invoices["path"]>().toEqualTypeOf<"/invoices">();
    expectTypeOf<Invoices["doc"]>().toEqualTypeOf<Invoice>();
  });

  it("types create from the zod body as the wire input, update falls back to Partial<doc>", () => {
    expectTypeOf<Invoices["create"]>().toEqualTypeOf<{ number: string; total?: number }>();
    expectTypeOf<Invoices["update"]>().toEqualTypeOf<Partial<Invoice>>();
  });

  it("types each action's input and whether it needs an id", () => {
    expectTypeOf<Invoices["actions"]["void"]>().toEqualTypeOf<{
      input: { reason: string };
      requiresId: true;
    }>();
    expectTypeOf<Invoices["actions"]["search"]>().toEqualTypeOf<{
      input: { q: string };
      requiresId: false;
    }>();
    expectTypeOf<Invoices["actions"]["archive"]>().toEqualTypeOf<{
      input: Record<string, unknown>;
      requiresId: true;
    }>();
    // @ts-expect-error -- undeclared action
    type _Missing = Invoices["actions"]["missing"];
  });

  it("honours an explicit prefix and a resource without actions", () => {
    const buildPlain = () =>
      defineResource({
        name: "ledger-entry",
        prefix: "/ledger",
        adapter,
        permissions: { list: requireAuth() },
      });
    type Ledger = InferResource<ReturnType<typeof buildPlain>>;
    expectTypeOf<Ledger["path"]>().toEqualTypeOf<"/ledger">();
    expectTypeOf<Ledger["create"]>().toEqualTypeOf<Partial<Invoice>>();
    expectTypeOf<keyof Ledger["actions"]>().toEqualTypeOf<never>();
    expect(typeof buildPlain).toBe("function");
  });
});

describe("InferResource reads crudInput", () => {
  const UpdateInvoice = z.strictObject({ total: z.number() });

  it("types create and update as the zod input of the crudInput schemas", () => {
    const build = () =>
      defineResource({
        name: "bill",
        adapter,
        permissions: { create: requireAuth(), update: requireAuth() },
        ...crudInput({ create: CreateInvoice, update: UpdateInvoice, parse: true }),
      });
    type Bills = InferResource<ReturnType<typeof build>>;
    expectTypeOf<Bills["create"]>().toEqualTypeOf<{ number: string; total?: number }>();
    expectTypeOf<Bills["update"]>().toEqualTypeOf<{ total: number }>();
    expect(typeof build).toBe("function");
  });

  it("falls back to Partial<doc> for a slot crudInput was not given or got as JSON Schema", () => {
    const build = () =>
      defineResource({
        name: "receipt",
        adapter,
        permissions: { create: requireAuth(), update: requireAuth() },
        ...crudInput({ create: { type: "object" }, update: UpdateInvoice }),
      });
    type Receipts = InferResource<ReturnType<typeof build>>;
    expectTypeOf<Receipts["create"]>().toEqualTypeOf<Partial<Invoice>>();
    expectTypeOf<Receipts["update"]>().toEqualTypeOf<{ total: number }>();
    const updateOnly = crudInput({ update: UpdateInvoice });
    expectTypeOf(updateOnly.customSchemas.update).toEqualTypeOf<
      { body: typeof UpdateInvoice } | undefined
    >();
    expectTypeOf(updateOnly.openApiSchemas.updateBody).toEqualTypeOf<
      typeof UpdateInvoice | undefined
    >();
    expect(typeof build).toBe("function");
  });

  it("keeps the named CrudInput type assignable from any call", () => {
    const wide: CrudInput = crudInput({ create: CreateInvoice });
    expect(wide.customSchemas.create).toBeDefined();
  });
});

describe("two declared resources stay one type to a generic", () => {
  it("infers one element type from resources of different names, schemas and actions", () => {
    const dispatch = () => defineResource({ name: "dispatch", adapter });
    const task = () =>
      defineResource({
        name: "execution-task",
        prefix: "/inventory/tasks",
        adapter,
        permissions: { create: requireAuth() },
        ...crudInput({ create: CreateInvoice }),
      });
    const quality = () =>
      defineResource({
        name: "quality",
        adapter,
        actions: { pass: { schema: VoidInvoice, handler: async () => null } },
      });
    const fleet = <T>(builds: readonly { build: () => T }[]): T[] => builds.map((b) => b.build());
    // Never called: the adapter is declared only. The compile is the assertion.
    const compile = () => {
      const built = fleet([{ build: dispatch }, { build: task }, { build: quality }]);
      expectTypeOf(built).items.toExtend<ReturnType<typeof dispatch>>();
      const declared: ReturnType<typeof dispatch> = task();
      return declared;
    };
    expectTypeOf<
      InferResource<ReturnType<typeof task>>["path"]
    >().toEqualTypeOf<"/inventory/tasks">();
    expectTypeOf<
      InferResource<ReturnType<typeof quality>>["actions"]["pass"]["input"]
    >().toEqualTypeOf<{ reason: string }>();
    expect(typeof compile).toBe("function");
  });
});

describe("ResourcePath follows the runtime plural", () => {
  it("is the English plural where the suffix rules decide it, string where a word list does", () => {
    expectTypeOf<ResourcePath<"category", never>>().toEqualTypeOf<"/categories">();
    expectTypeOf<ResourcePath<"day", never>>().toEqualTypeOf<"/days">();
    expectTypeOf<ResourcePath<"branch", never>>().toEqualTypeOf<"/branches">();
    expectTypeOf<ResourcePath<"tax", never>>().toEqualTypeOf<"/taxes">();
    expectTypeOf<ResourcePath<"order-item", never>>().toEqualTypeOf<"/order-items">();
    expectTypeOf<ResourcePath<"hero", never>>().toEqualTypeOf<string>();
    expectTypeOf<ResourcePath<"person", never>>().toEqualTypeOf<string>();
    expectTypeOf<ResourcePath<"series", never>>().toEqualTypeOf<string>();
    expectTypeOf<ResourcePath<"category", "/cats">>().toEqualTypeOf<"/cats">();
  });
});
