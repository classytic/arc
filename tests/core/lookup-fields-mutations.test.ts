/**
 * `PATCH /:id` and `DELETE /:id` resolve a row by every key `GET /:id` resolves (the primary
 * key, then each `lookupFields` key), under the same tenant scope; a declared `writes` verb
 * receives the repository's own key for the row, whichever key the route carried.
 */

import { Repository } from "@classytic/mongokit";
import type { DataAdapter } from "@classytic/repo-core/adapter";
import Fastify, { type FastifyInstance } from "fastify";
import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose, { Schema } from "mongoose";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { arcCorePlugin } from "../../src/core/arcCorePlugin.js";
import { defineResource } from "../../src/index.js";
import { allowPublic } from "../../src/permissions/index.js";

interface Doc {
  _id?: string;
  code?: string;
  organizationId?: string;
  name?: string;
}

const ORG_A = "org_a";
const ORG_B = "org_b";

let mongoServer: MongoMemoryServer;
let Model: mongoose.Model<Doc>;
const verbIds: string[] = [];

async function memberScope(request: {
  headers: Record<string, string | string[] | undefined>;
  user?: unknown;
  scope?: unknown;
}): Promise<void> {
  const orgId = request.headers["x-org"];
  if (typeof orgId !== "string") return;
  request.user = { id: "u1", roles: ["member"] };
  request.scope = {
    kind: "member",
    userId: "u1",
    userRoles: ["member"],
    organizationId: orgId,
    orgRoles: ["member"],
  };
}

async function buildApp(opts: {
  repoIdField?: string;
  lookupFields: string[];
  verb?: boolean;
}): Promise<FastifyInstance> {
  const repo = new Repository<Doc>(
    Model,
    [],
    {},
    opts.repoIdField ? { idField: opts.repoIdField } : {},
  );
  const adapter: DataAdapter<Doc> = {
    repository: repo as unknown as DataAdapter<Doc>["repository"],
    type: "mongoose",
    name: "keyed",
  };
  const resource = defineResource<Doc>({
    name: "keyed",
    adapter,
    tenantField: "organizationId",
    lookupFields: opts.lookupFields,
    permissions: {
      list: allowPublic(),
      get: allowPublic(),
      create: allowPublic(),
      update: allowPublic(),
      delete: allowPublic(),
    },
    ...(opts.verb
      ? {
          writes: {
            update: async (id: string, data: Partial<Doc>) => {
              verbIds.push(id);
              return Model.findOneAndUpdate(
                { [opts.repoIdField ?? "_id"]: id },
                { $set: { name: data.name } },
                { returnDocument: "after" },
              ).lean();
            },
          },
        }
      : {}),
  });
  const app = Fastify({ logger: false });
  app.addHook("onRequest", memberScope);
  await app.register(arcCorePlugin);
  await app.register(resource.toPlugin());
  await app.ready();
  return app;
}

const patch = (app: FastifyInstance, id: string, org: string, name: string) =>
  app.inject({
    method: "PATCH",
    url: `/keyeds/${id}`,
    headers: { "x-org": org },
    payload: { name },
  });
const del = (app: FastifyInstance, id: string, org: string) =>
  app.inject({ method: "DELETE", url: `/keyeds/${id}`, headers: { "x-org": org } });

beforeAll(async () => {
  mongoServer = await MongoMemoryServer.create();
  await mongoose.connect(mongoServer.getUri());
  Model = mongoose.model<Doc>(
    "LookupMutationDoc",
    new Schema<Doc>({ code: String, organizationId: String, name: String }, { timestamps: true }),
  );
}, 60_000);

afterAll(async () => {
  await mongoose.disconnect();
  await mongoServer.stop();
});

beforeEach(async () => {
  await Model.deleteMany({});
  verbIds.length = 0;
});

describe("a business primary key with `_id` as the alternate", () => {
  it("PATCH by `_id` updates the row and the verb receives the business key", async () => {
    const app = await buildApp({ repoIdField: "code", lookupFields: ["_id"], verb: true });
    const doc = await Model.create({ code: "EMP-1", organizationId: ORG_A, name: "Ayesha" });
    const res = await patch(app, String(doc._id), ORG_A, "Ayesha Rahman");
    expect(res.statusCode, res.body).toBe(200);
    expect(verbIds).toEqual(["EMP-1"]);
    expect((await Model.findById(doc._id).lean())?.name).toBe("Ayesha Rahman");
    await app.close();
  });

  it("PATCH by the business key still works", async () => {
    const app = await buildApp({ repoIdField: "code", lookupFields: ["_id"], verb: true });
    const doc = await Model.create({ code: "EMP-2", organizationId: ORG_A, name: "Babul" });
    expect((await patch(app, "EMP-2", ORG_A, "Babul Mia")).statusCode).toBe(200);
    expect(verbIds).toEqual(["EMP-2"]);
    expect((await Model.findById(doc._id).lean())?.name).toBe("Babul Mia");
    await app.close();
  });

  it("PATCH by `_id` of another tenant's row is a 404 and writes nothing", async () => {
    const app = await buildApp({ repoIdField: "code", lookupFields: ["_id"], verb: true });
    const doc = await Model.create({ code: "EMP-3", organizationId: ORG_B, name: "Chandra" });
    expect((await patch(app, String(doc._id), ORG_A, "Hijacked")).statusCode).toBe(404);
    expect(verbIds).toEqual([]);
    expect((await Model.findById(doc._id).lean())?.name).toBe("Chandra");
    await app.close();
  });
});

describe("`_id` primary with a business alternate", () => {
  it("PATCH and DELETE by the business key resolve the row (default repo.update / delete)", async () => {
    const app = await buildApp({ lookupFields: ["code"] });
    const doc = await Model.create({ code: "INV-9", organizationId: ORG_A, name: "Draft" });
    const res = await patch(app, "INV-9", ORG_A, "Final");
    expect(res.statusCode, res.body).toBe(200);
    expect((await Model.findById(doc._id).lean())?.name).toBe("Final");
    expect((await del(app, "INV-9", ORG_B)).statusCode).toBe(404);
    const gone = await del(app, "INV-9", ORG_A);
    expect(gone.statusCode, gone.body).toBe(200);
    expect(await Model.findById(doc._id).lean()).toBeNull();
    await app.close();
  });
});
