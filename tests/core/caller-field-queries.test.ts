/** A field a caller's response masks is refused by every query that could answer it another way. */
import { describe, expect, it, vi } from "vitest";
import { BaseController } from "../../src/core/BaseController.js";
import { fields } from "../../src/permissions/fields.js";
import type { RequestScope } from "../../src/scope/types.js";
import { createMockRepository } from "../../src/testing/mocks.js";
import type { IRequestContext } from "../../src/types/index.js";

const PERMISSIONS = {
  "variants.costPrice": fields.visibleTo(["buyer"]),
  email: fields.redactFor(["viewer"]),
  slug: fields.writableBy(["buyer"]),
};
const member = (...orgRoles: string[]): RequestScope => ({
  kind: "member",
  userId: "u1",
  organizationId: "b1",
  orgRoles,
  userRoles: [],
});

function list(query: Record<string, unknown>, scope: RequestScope = { kind: "public" }) {
  const repo = Object.assign(createMockRepository(), {
    distinct: vi.fn(async () => ["value"]),
    count: vi.fn(async () => 1),
  });
  const controller = new BaseController(repo as never, { resourceName: "product" });
  const answer = controller.list({
    query,
    body: {},
    params: {},
    headers: {},
    user: null,
    metadata: { _scope: scope, arc: { fields: PERMISSIONS } },
  } as unknown as IRequestContext);
  return answer.then(
    (r) => r.status,
    (e: { statusCode?: number; status?: number }) => e.statusCode ?? e.status,
  );
}

describe("a field kept from the caller", () => {
  it.each([
    ["its distinct values", { _distinct: "variants.costPrice" }],
    ["a value inside it", { _distinct: "variants.costPrice.amount" }],
    ["its value at an index", { _distinct: "variants.0.costPrice" }],
    ["the parent that carries it", { _distinct: "variants" }],
    ["an order by it", { sort: "-variants.costPrice.amount" }],
    ["an order by its parent", { sort: "variants" }],
    ["a cursor over it", { mode: "keyset", sort: "variants.costPrice.amount" }],
    ["a filter on it", { "variants.costPrice.amount": { gt: "5" } }],
    ["a count behind a filter on it", { _count: "true", "variants.costPrice": "5" }],
  ])("%s is refused, and answered to a role that may read it", async (_what, query) => {
    expect(await list(query)).toBe(400);
    expect(await list(query, member("cashier"))).toBe(400);
    expect(await list(query, member("buyer"))).toBe(200);
  });

  it("a redacted field is refused to the roles it is redacted for only", async () => {
    expect(await list({ _distinct: "email" }, member("viewer"))).toBe(400);
    expect(await list({ _distinct: "email" }, member("buyer"))).toBe(200);
  });

  it("a write rule and an unrelated field block nothing", async () => {
    expect(await list({ _distinct: "slug", sort: "slug" })).toBe(200);
  });
});
