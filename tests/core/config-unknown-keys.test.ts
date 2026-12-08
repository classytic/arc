import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { defineResource } from "../../src/core/defineResource.js";
import { ARC_REMOVALS } from "../../src/meta/apiChanges.js";
import { allowPublic } from "../../src/permissions/index.js";
import type { ArcBootError } from "../../src/utils/bootError.js";

function refusal(config: Record<string, unknown>): ArcBootError {
  try {
    defineResource({ name: "probe", crud: false, ...config } as never);
  } catch (err) {
    return err as ArcBootError;
  }
  throw new Error("defineResource accepted the config");
}

describe("defineResource refuses config keys it does not read", () => {
  it("lists every unknown and removed key in one ArcBootError, each with a fix", () => {
    const err = refusal({
      additionalRoutes: [],
      onRegister() {},
      permisions: {},
      routes: [
        {
          method: "GET",
          path: "/x",
          permissions: allowPublic(),
          handler: async () => ({ data: 1 }),
          raw: true, // arc:allow-removed-raw -- the refusal under test
        },
      ],
    });
    expect(err.name).toBe("ArcBootError");
    expect(err.code).toBe("boot-failed");
    const byKey = Object.fromEntries(
      err.problems.map((p) => [/`([^`]+)`/.exec(p.message)?.[1], p]),
    );
    expect(byKey.additionalRoutes).toMatchObject({ code: "config-removed-key" });
    expect(byKey.additionalRoutes?.fix).toContain("routes");
    expect(byKey.onRegister).toMatchObject({ code: "config-removed-key" });
    expect(byKey.permisions).toMatchObject({
      code: "config-unknown-key",
      fix: "did you mean `permissions`?",
    });
    expect(byKey.raw).toMatchObject({ code: "config-removed-key" });
    expect(byKey.raw?.message).toContain("routes[0] (GET /x)");
    expect(err.message).toContain("[config-unknown-key]");
  });

  it("checks action definitions too", () => {
    const err = refusal({
      actions: { approve: { handler: async () => ({}), permissions: allowPublic(), shema: {} } },
    });
    expect(err.problems).toEqual([
      expect.objectContaining({ code: "config-unknown-key", fix: "did you mean `schema`?" }),
    ]);
  });

  it("accepts a config of known keys", () => {
    expect(() =>
      defineResource({
        name: "fine",
        crud: false,
        routes: [
          {
            method: "GET",
            path: "/x",
            permissions: allowPublic(),
            handler: async () => ({ data: 1 }),
          },
        ],
      }),
    ).not.toThrow();
  });

  it("every row of wiki/removed.md that names a resource or route key is in ARC_REMOVALS", () => {
    const removed = readFileSync(new URL("../../wiki/removed.md", import.meta.url), "utf8");
    const keys = new Set(ARC_REMOVALS.map((r) => r.key));
    for (const key of ["additionalRoutes", "onRegister", "raw", "createActionRouter"]) {
      expect(removed).toContain(key);
      expect(keys.has(key)).toBe(true);
    }
  });
});
