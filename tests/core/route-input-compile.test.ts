/**
 * `routeInput` parses with the AOT-compiled copy of its schema (`z.compile`), made once on the
 * first parse; results and 400 details are the standard parser's.
 */

import type { FastifyReply, FastifyRequest } from "fastify";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { routeInput } from "../../src/core/routeInput.js";
import { ValidationError } from "../../src/utils/errors.js";
import { ensureSchemaConverter } from "../../src/utils/schemaConverter.js";

async function run(preHandler: ReturnType<typeof routeInput>["preHandler"], body: unknown) {
  const request = { body } as FastifyRequest;
  await preHandler[0]?.call({} as never, request, {} as FastifyReply);
  return request.body;
}

beforeAll(async () => {
  await ensureSchemaConverter();
});

describe("routeInput parses with the compiled schema", () => {
  it("does not run the standard parser on valid input", async () => {
    const body = z.object({ name: z.string().trim(), qty: z.number().int().default(1) });
    const standard = vi.spyOn(body, "safeParse");
    const { preHandler } = routeInput({ body });
    expect(await run(preHandler, { name: "  tile " })).toEqual({ name: "tile", qty: 1 });
    expect(await run(preHandler, { name: "grout", qty: 3 })).toEqual({ name: "grout", qty: 3 });
    expect(standard).not.toHaveBeenCalled();
  });

  it("reports the same 400 details as the standard parser", async () => {
    const body = z.strictObject({ name: z.string().min(2), qty: z.number().positive() });
    const { preHandler } = routeInput({ body });
    const bad = { name: "x", qty: -1, extra: true };
    const error = await run(preHandler, bad).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ValidationError);
    const expected = body.safeParse(bad).error?.issues.map((issue) => ({
      field: issue.path.map(String).join("."),
      message: issue.message,
    }));
    expect((error as ValidationError).details).toEqual({ errors: expected });
  });

  it("keeps a schema it cannot compile on the standard parser", async () => {
    const body = z.object({ code: z.string() }).refine(async (v) => v.code !== "taken");
    const { preHandler } = routeInput({ body });
    // An async refinement cannot run under the synchronous parse: the standard parser reports it.
    await expect(run(preHandler, { code: "free" })).rejects.toThrow();
  });
});
