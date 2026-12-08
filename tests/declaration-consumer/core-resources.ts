/** The `./core` twin of `resources.ts`: `defineResource` with `crudInput` and `routeInput`, unannotated. */
import { crudInput, defineResource, routeInput } from "@classytic/arc/core";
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

const CreateNote = z.object({ title: z.string() });

export function createCoreNoteResource() {
  return defineResource<Note>({
    name: "core-note",
    adapter: { type: "custom", name: "core-notes", repository },
    permissions: { list: allowPublic() },
    ...crudInput({ create: CreateNote, update: CreateNote.partial(), parse: true }),
    routes: [
      {
        method: "POST",
        path: "/search",
        permissions: allowPublic(),
        ...routeInput({ body: z.object({ q: z.string() }) }),
        handler: async () => ({ data: [] }),
      },
    ],
  });
}
