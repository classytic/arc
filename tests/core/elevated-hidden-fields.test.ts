/**
 * `fields.hidden()` means "never in the API", for every caller.
 *
 * Elevation (platform admin) stands in for every ROLE, so it skips `visibleTo`,
 * `writableBy` and `redactFor`. It used to skip the whole field map, `hidden()`
 * included, so an elevated admin's GET returned the password hash the resource
 * had declared hidden. And the `fieldPermissions` capability map named hidden
 * fields to every caller, telling a client nothing it could use.
 */
import { describe, expect, it } from "vitest";
import { sendControllerResponse } from "../../src/core/fastifyAdapter.js";
import { fieldPermissionsForScope, fields } from "../../src/permissions/fields.js";

const FIELDS = {
  passwordHash: fields.hidden(),
  cost: fields.visibleTo(["staff"]),
  status: fields.writableBy(["staff"]),
};
const DOC = { id: "s1", name: "web-1", passwordHash: "h", cost: 74, status: "ok" };

function send(
  scope: unknown,
  user: unknown,
  data: unknown = { ...DOC },
  schemaOptions: unknown = undefined,
) {
  let body: unknown;
  const reply = {
    code() {
      return reply;
    },
    header() {
      return reply;
    },
    send(b: unknown) {
      body = b;
      return reply;
    },
  };
  const request = { scope, user, arc: { fields: FIELDS, schemaOptions } };
  sendControllerResponse(reply as never, { data, status: 200 }, request as never);
  return body as Record<string, unknown>;
}

const ELEVATED = { kind: "elevated", userId: "admin", elevatedBy: "admin" };
const MEMBER = {
  kind: "member",
  userId: "u1",
  userRoles: [],
  organizationId: "o1",
  orgRoles: ["viewer"],
};

describe("fieldPermissionsForScope", () => {
  it("non-elevated callers get the whole map", () => {
    expect(fieldPermissionsForScope(FIELDS, false)).toBe(FIELDS);
  });

  it("elevated callers keep only hidden()", () => {
    expect(fieldPermissionsForScope(FIELDS, true)).toEqual({ passwordHash: { _type: "hidden" } });
  });

  it("elevated with no hidden fields -> undefined (no stripping pass)", () => {
    expect(fieldPermissionsForScope({ cost: fields.visibleTo(["staff"]) }, true)).toBeUndefined();
  });
});

describe("REST responses", () => {
  it("elevated admin sees role-gated fields but never a hidden one", () => {
    const body = send(ELEVATED, { id: "admin", role: [] });
    expect(body.cost).toBe(74);
    expect(body).not.toHaveProperty("passwordHash");
    // nothing is restricted for elevation once hidden() is left out of the map
    expect(body).not.toHaveProperty("fieldPermissions");
  });

  it("capabilities never name a hidden field", () => {
    const body = send(MEMBER, { id: "u1", role: [] });
    expect(body).not.toHaveProperty("passwordHash");
    expect(body).not.toHaveProperty("cost");
    const caps = body.fieldPermissions as Record<string, unknown>;
    expect(caps).not.toHaveProperty("passwordHash");
    expect(caps.cost).toEqual({ readable: false, writable: true });
    expect(caps.status).toEqual({ readable: true, writable: false });
  });

  it("a systemManaged field is never advertised as writable (the sanitizer strips it)", () => {
    const body = send(
      MEMBER,
      { id: "u1", role: [] },
      { ...DOC },
      {
        fieldRules: { cost: { systemManaged: true } },
      },
    );
    const caps = body.fieldPermissions as Record<string, unknown>;
    expect(caps.cost).toEqual({ readable: false, writable: false });
  });

  it("list responses strip hidden() for elevated callers too", () => {
    const page = { data: [{ ...DOC }, { ...DOC, id: "s2" }], page: 1, limit: 20, total: 2 };
    const body = send(ELEVATED, { id: "admin", role: [] }, page);
    const rows = body.data as Record<string, unknown>[];
    expect(rows).toHaveLength(2);
    for (const row of rows) expect(row).not.toHaveProperty("passwordHash");
  });
});
