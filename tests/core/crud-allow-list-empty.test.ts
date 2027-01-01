/** `crud` lists the operations to mount: a list that turns nothing on is a mistake, named where it is written. */
import { describe, expect, it } from "vitest";
import { defineResource } from "../../src/core/defineResource.js";

const routes = [
  { method: "GET" as const, path: "/ping", permissions: () => true, handler: async () => ({ data: "pong" }) },
];

describe("a crud list that mounts nothing", () => {
  it("is refused with the resource, the list and the fix", () => {
    expect(() => defineResource({ name: "tag", crud: { delete: false }, routes } as never)).toThrow(
      /'tag'\): `crud: \{"delete":false\}` mounts no operation[^]*`crud: false`/,
    );
  });

  it("`crud: false` says it on purpose", () => {
    expect(() => defineResource({ name: "tag", crud: false, routes } as never)).not.toThrow();
  });
});
