/**
 * Two things a caller allowed to list or delete must not get for free: the records that were
 * deleted, and erasing one for good.
 */

import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { defineResource } from "../../src/core/defineResource.js";
import { createApp } from "../../src/factory/createApp.js";
import { allowPublic, requireAuth, requireRoles } from "../../src/permissions/index.js";
import type { ResourcePermissions } from "../../src/types/index.js";

let app: FastifyInstance | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});

const repository = {
  getAll: vi.fn(async () => ({ data: [], total: 0 })),
  getById: vi.fn(async () => ({ _id: "1" })),
  getOne: vi.fn(async () => ({ _id: "1" })),
  create: vi.fn(async (data: object) => ({ _id: "1", ...data })),
  update: vi.fn(async (_id: string, data: object) => ({ _id: "1", ...data })),
  delete: vi.fn(async (_id: string, _options?: object) => ({ message: "deleted", soft: true })),
  deleteMany: vi.fn(async (_filter: object, _options?: object) => ({ deletedCount: 1 })),
  getDeleted: vi.fn(async () => [{ _id: "9" }]),
  restore: vi.fn(async () => ({ _id: "9" })),
};

async function boot(permissions: ResourcePermissions) {
  vi.clearAllMocks();
  const resource = defineResource({
    name: "note",
    adapter: { type: "mock", name: "mock", repository } as never,
    permissions,
    presets: ["softDelete", "bulk"],
    tenantField: false,
  } as never);
  app = await createApp({
    logger: false,
    preset: "testing",
    auth: { type: "jwt", jwt: { secret: "test-secret-that-is-32-characters!" } },
    resources: [resource],
  } as never);
  await app.ready();
  const sign = (roles: string[]) => {
    const token = (
      app as unknown as { auth: { issueTokens(p: object): { accessToken: string } } }
    ).auth.issueTokens({ id: "u1", roles }).accessToken;
    return { authorization: `Bearer ${token}` };
  };
  return { server: app, user: sign(["user"]), admin: sign(["admin"]) };
}

const open = { list: allowPublic(), get: allowPublic(), create: requireAuth() };

describe("GET /deleted", () => {
  it("is not public because the list is: whoever may restore may look", async () => {
    const { server, user, admin } = await boot({
      ...open,
      update: requireRoles(["admin"]),
      delete: requireRoles(["admin"]),
    });
    const get = (headers?: Record<string, string>) =>
      server.inject({ method: "GET", url: "/notes/deleted", ...(headers ? { headers } : {}) });
    expect((await get()).statusCode).toBe(401);
    expect((await get(user)).statusCode).toBe(403);
    expect(repository.getDeleted).not.toHaveBeenCalled();
    expect((await get(admin)).statusCode).toBe(200);
  });

  it("keeps a list gate that is not public", async () => {
    const { server, user } = await boot({
      ...open,
      list: requireAuth(),
      update: requireRoles(["admin"]),
      delete: requireRoles(["admin"]),
    });
    const res = await server.inject({ method: "GET", url: "/notes/deleted", headers: user });
    expect(res.statusCode).toBe(200);
  });
});

describe("a permanent delete", () => {
  const erase = [
    ["?hard=true", { method: "DELETE", url: "/notes/1?hard=true" }],
    ["a body mode", { method: "DELETE", url: "/notes/1", payload: { mode: "hard" } }],
    ["bulk", { method: "DELETE", url: "/notes/bulk", payload: { filter: { a: 1 }, mode: "hard" } }],
    [
      "bulk ?hard=true",
      { method: "DELETE", url: "/notes/bulk?hard=true", payload: { filter: { a: 1 } } },
    ],
  ] as const;

  const modes = () =>
    [...repository.delete.mock.calls, ...repository.deleteMany.mock.calls].map(
      ([, options]) => (options as { mode?: string } | undefined)?.mode,
    );

  it.each(erase)("is refused when the resource does not allow it (%s)", async (_name, request) => {
    const { server, admin } = await boot({ ...open, update: requireAuth(), delete: requireAuth() });
    const res = await server.inject({ ...request, headers: admin });
    expect(modes()).not.toContain("hard");
    expect(res.statusCode).toBe(403);
    expect(res.json().message).toContain("permissions.hardDelete");
  });

  it.each(erase)("runs for whom permissions.hardDelete allows (%s)", async (_name, request) => {
    const { server, user, admin } = await boot({
      ...open,
      update: requireAuth(),
      delete: requireAuth(),
      hardDelete: requireRoles(["admin"]),
    });
    expect((await server.inject({ ...request, headers: user })).statusCode).toBe(403);
    expect(modes()).toEqual([]);
    expect((await server.inject({ ...request, headers: admin })).statusCode).toBe(200);
    expect(modes()).toEqual(["hard"]);
  });

  it("still needs the delete permission", async () => {
    const { server, user } = await boot({
      ...open,
      update: requireAuth(),
      delete: requireRoles(["admin"]),
      hardDelete: requireAuth(),
    });
    const res = await server.inject({ method: "DELETE", url: "/notes/1?hard=true", headers: user });
    expect(res.statusCode).toBe(403);
    expect(modes()).toEqual([]);
  });

  it("leaves an ordinary delete alone", async () => {
    const { server, user } = await boot({ ...open, update: requireAuth(), delete: requireAuth() });
    const res = await server.inject({ method: "DELETE", url: "/notes/1", headers: user });
    expect(res.statusCode).toBe(200);
    expect(modes()).toEqual([undefined]);
  });
});
