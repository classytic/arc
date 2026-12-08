/**
 * A downstream package's resource factories with no return annotation, importing only the root
 * entry: every type `defineResource` infers must be nameable from it, or this fails with TS2883.
 * Run by `scripts/check-declaration-emit.mjs`; `core-resources.ts` is the `./core` twin.
 */
import { defineResource, type ResourceDefinition } from "@classytic/arc";
import { allowPublic } from "@classytic/arc/permissions";
import { z } from "zod";

interface Note {
  _id: string;
  title: string;
}

const repository = {
  getAll: async () => ({ data: [] as Note[] }),
  getById: async () => null as Note | null,
  create: async (data: Partial<Note>) => data as Note,
  update: async () => null as Note | null,
  delete: async () => ({ success: true, message: "deleted" }),
};

export function createNoteResource() {
  return defineResource<Note>({
    name: "note",
    adapter: { type: "custom", name: "notes", repository },
    permissions: { list: allowPublic(), get: allowPublic() },
    routes: [
      {
        method: "POST",
        path: "/search",
        permissions: allowPublic(),
        schema: { body: z.object({ q: z.string() }) },
        handler: async () => ({ data: [] }),
      },
    ],
    actions: {
      archive: { permissions: allowPublic(), handler: async () => ({ ok: true }) },
    },
  });
}

/** Annotated with the bare class: the return context must not infer the document as `unknown`. */
export function createAccountResource(): ResourceDefinition {
  return defineResource({ name: "account", prefix: "/accounts", crud: false, routes: [] });
}

/** A CRUD body given as JSON Schema: the declaration records the fallback, never the raw object. */
export function createDraftResource() {
  return defineResource<Note>({
    name: "draft",
    adapter: { type: "custom", name: "drafts", repository },
    permissions: { create: allowPublic() },
    customSchemas: { create: { body: z.toJSONSchema(z.object({ title: z.string() })) } },
  });
}
