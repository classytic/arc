/**
 * Field permissions on a dotted path: reads, writes and the boot check. `visibleTo`, `redactFor`, `writableBy` and
 * `hidden` reach the path at its depth, through arrays, and never change the source; a path that could never match
 * refuses when the resource is defined; a caller with no sign-in is not told the name of a field it may not read.
 */
import { describe, expect, it } from "vitest";
import { sendControllerResponse } from "../../src/core/fastifyAdapter.js";
import {
  applyFieldReadPermissions,
  applyFieldWritePermissions,
  assertFieldPathsMatch,
  fields,
} from "../../src/permissions/fields.js";

const product = () => ({
  name: "Kettle",
  pricing: { base: 1150, cost: 600 },
  variants: [
    { sku: "A", cost: 600 },
    { sku: "B", cost: 610 },
  ],
});
const VISIBLE = { "pricing.cost": fields.visibleTo(["admin"]), "variants.cost": fields.visibleTo(["admin"]) };

describe("reads on a dotted path", () => {
  it.each([[[]], [["cashier"]]])("visibleTo strips the nested value for %j and leaves the source alone", (roles) => {
    const source = product();
    expect(applyFieldReadPermissions(source, VISIBLE, roles)).toEqual({
      name: "Kettle",
      pricing: { base: 1150 },
      variants: [{ sku: "A" }, { sku: "B" }],
    });
    expect(source).toEqual(product());
  });

  it("visibleTo keeps it for an admitted role", () => {
    expect(applyFieldReadPermissions(product(), VISIBLE, ["admin"])).toEqual(product());
  });

  it("redactFor replaces the nested value, null included, and adds no stray key", () => {
    const rule = { "variants.cost": fields.redactFor(["cashier"], null) };
    expect(applyFieldReadPermissions(product(), rule, ["cashier"])).toEqual({
      ...product(),
      variants: [
        { sku: "A", cost: null },
        { sku: "B", cost: null },
      ],
    });
    expect(applyFieldReadPermissions({ name: "x" }, rule, ["cashier"])).toEqual({ name: "x" });
  });
});

describe("writes on a dotted path", () => {
  const rules = { "pricing.cost": fields.writableBy(["admin"]), "variants.cost": fields.hidden() };

  it.each([
    ["nested", { pricing: { base: 1, cost: 2 } }, { pricing: { base: 1 } }, ["pricing.cost"]],
    ["through an array", { variants: [{ sku: "A", cost: 2 }] }, { variants: [{ sku: "A" }] }, ["variants.cost"]],
    ["a flat key", { "pricing.cost": 2, name: "x" }, { name: "x" }, ["pricing.cost"]],
    ["a flat key with an index", { "variants.0.cost": 2 }, {}, ["variants.cost"]],
    ["a flat key naming a parent", { "variants.0": { sku: "A", cost: 2 } }, { "variants.0": { sku: "A" } }, ["variants.cost"]],
    ["nothing of it", { pricing: { base: 1 }, "variants.0.sku": "A" }, { pricing: { base: 1 }, "variants.0.sku": "A" }, []],
  ])("%s", (_name, body, left, denied) => {
    const source = structuredClone(body);
    expect(applyFieldWritePermissions(body as Record<string, unknown>, rules, ["cashier"])).toEqual({ body: left, deniedFields: denied });
    expect(body).toEqual(source);
  });

  it("an admitted role writes it; hidden() stays unwritable", () => {
    const { body, deniedFields } = applyFieldWritePermissions({ pricing: { cost: 2 }, variants: [{ cost: 1 }] }, rules, ["admin"]);
    expect(body).toEqual({ pricing: { cost: 2 }, variants: [{}] });
    expect(deniedFields).toEqual(["variants.cost"]);
  });

  it("visibleTo restricts reading only: a form may submit what only staff read", () => {
    expect(applyFieldWritePermissions({ pricing: { cost: 2 } }, VISIBLE, []).deniedFields).toEqual([]);
  });
});

describe("a path that can never match refuses", () => {
  const adapter = {
    getSchemaMetadata: () => ({
      fields: { name: { type: "string" }, variants: { type: "array" }, "pricing.base": { type: "number" }, "pricing.cost": { type: "number" } },
    }),
  };
  const check = (path: string, rule = fields.visibleTo(["admin"]), over: unknown = adapter) => () => assertFieldPathsMatch("product", { [path]: rule }, over);

  it.each(["variants[].cost", "variants.0.cost", "variants.$.cost", "pricing..cost", "pricing.", " cost"])("malformed: %s", (path) => {
    expect(check(path)).toThrow(/joined by dots/);
    expect(check(path, fields.hidden(), undefined)).toThrow(/joined by dots/);
  });

  it.each(["varaints.cost", "pricing.csot", "name.cost", "margin"])("absent from the schema: %s", (path) => {
    expect(check(path)).toThrow(/does not have/);
  });

  it.each(["variants.cost", "pricing.cost", "pricing", "name"])("held by the schema: %s", (path) => {
    expect(check(path)).not.toThrow();
  });

  it("hidden() is not judged against the schema: an open user model never lists the password it hides", () => {
    expect(check("password", fields.hidden())).not.toThrow();
    expect(check("pass..word", fields.hidden())).toThrow(/joined by dots/);
  });

  it("a computed value says so, and an adapter that describes nothing is not judged", () => {
    expect(check("margin", { ...fields.visibleTo(["admin"]), computed: true })).not.toThrow();
    expect(check("margin", fields.visibleTo(["admin"]), {})).not.toThrow();
  });
});

describe("the capability map of an answer", () => {
  const send = (scope: unknown, user?: unknown) => {
    let body: Record<string, unknown> = {};
    const reply = { code: () => reply, header: () => reply, send: (b: Record<string, unknown>) => ((body = b), reply) };
    const request = { scope, user, arc: { fields: { ...VISIBLE, name: fields.writableBy(["admin"]) } } };
    sendControllerResponse(reply as never, { data: product(), status: 200 }, request as never);
    return Object.keys((body.fieldPermissions as object | undefined) ?? {});
  };

  it("names no unreadable field to a caller with no sign-in, and tells a member what it may not read", () => {
    expect(send({ kind: "public" })).toEqual(["name"]);
    expect(send({ kind: "member", userId: "u", userRoles: [], organizationId: "o", orgRoles: ["cashier"] }, { id: "u" })).toEqual(["pricing.cost", "variants.cost", "name"]);
  });
});
