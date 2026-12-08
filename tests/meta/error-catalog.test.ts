import { readFileSync } from "node:fs";
import { ARC_ERROR_CODES } from "@classytic/repo-core/errors";
import { describe, expect, it } from "vitest";
import { defineResource } from "../../src/core/defineResource.js";
import {
  ARC_ERROR_CATALOG,
  ARC_OTHER_ERRORS,
  ARC_WIRE_ERRORS,
  errorDocAnchor,
} from "../../src/meta/errorCatalog.js";
import { renderErrorReference } from "../../src/meta/renderDocs.js";
import type { ArcBootError } from "../../src/utils/bootError.js";
import { emittedCodes, sourceFiles } from "./emitted-codes.js";

const emitted = emittedCodes();

describe("the error catalog and the code agree, in both directions", () => {
  it("the scan sees enough codes to mean something", () => {
    expect(emitted.size).toBeGreaterThanOrEqual(60);
  });

  it("every code emitted in src/ is catalogued", () => {
    const missing = [...emitted].filter((c) => ARC_ERROR_CATALOG[c] === undefined);
    expect(missing).toEqual([]);
  });

  it("every boot and diagnostic code in the catalog is emitted somewhere", () => {
    const unused = Object.entries(ARC_OTHER_ERRORS)
      .filter(([, e]) => e.kind === "boot" || e.kind === "diagnostic")
      .map(([code]) => code)
      .filter((code) => !emitted.has(code));
    expect(unused).toEqual([]);
  });

  it("every repo-core arc wire code has an entry with a status and a fix", () => {
    for (const code of Object.values(ARC_ERROR_CODES)) {
      const entry = ARC_WIRE_ERRORS[code];
      expect(entry, code).toBeDefined();
      expect(entry.status).toBeGreaterThanOrEqual(400);
      expect(entry.fix.length).toBeGreaterThan(5);
    }
  });
});

describe("the rendered reference", () => {
  const md = renderErrorReference();

  it("has one anchor per catalogued code", () => {
    for (const code of Object.keys(ARC_ERROR_CATALOG)) {
      expect(md).toContain(`<a id="${errorDocAnchor(code)}"></a>`);
    }
  });

  it("names every fix", () => {
    for (const entry of Object.values(ARC_ERROR_CATALOG)) expect(md).toContain(entry.fix);
  });
});

describe("one boot-error shape", () => {
  function bootFailure(config: Record<string, unknown>): ArcBootError {
    try {
      defineResource({ name: "shape", ...config } as never);
    } catch (err) {
      return err as ArcBootError;
    }
    throw new Error("accepted");
  }

  it("a custom route without permissions is an ArcBootError with a code, a fix and a docs pointer", () => {
    const err = bootFailure({
      crud: false,
      routes: [{ method: "GET", path: "/x", handler: async () => ({ data: 1 }) }],
    });
    expect(err.name).toBe("ArcBootError");
    expect(err.code).toBe("route-permissions-missing");
    expect(err.problems[0]?.fix).toBe(ARC_OTHER_ERRORS["route-permissions-missing"].fix);
    expect(err.message).toContain("dist/agent-docs/errors.md#route-permissions-missing");
  });

  it("a structural config error (validateResourceConfig) is an ArcBootError too", () => {
    const err = bootFailure({ name: "", crud: false });
    expect(err.name).toBe("ArcBootError");
    expect(err.problems.every((p) => typeof p.code === "string" && p.fix.length > 0)).toBe(true);
  });

  it("fatal resource diagnostics are an ArcBootError carrying the catalogued fix", () => {
    const err = bootFailure({
      crud: false,
      actions: {
        close: {
          handler: async () => ({}),
          permissions: () => true,
          schema: { body: { type: "object" } },
        },
      },
    });
    expect(err.name).toBe("ArcBootError");
    expect(err.code).toBe("schema.slot_wrapper");
    expect(err.problems[0]?.fix).toBe(ARC_OTHER_ERRORS["schema.slot_wrapper"].fix);
  });
});

describe("plain `throw new Error(` in src/ only falls", () => {
  it("is at or under the recorded baseline", () => {
    const baseline = JSON.parse(
      readFileSync(new URL("./plain-throw-baseline.json", import.meta.url), "utf8"),
    ) as { count: number };
    const count = sourceFiles()
      .map((f) => (readFileSync(f, "utf8").match(/throw new Error\(/g) ?? []).length)
      .reduce((a, b) => a + b, 0);
    expect(
      count,
      "more plain throws than the baseline: throw an ArcError/ArcBootError",
    ).toBeLessThanOrEqual(baseline.count);
    expect(count, `fewer plain throws (${count}): lower plain-throw-baseline.json`).toBe(
      baseline.count,
    );
  });
});
