import { afterEach, describe, expect, it, vi } from "vitest";

async function load(env: string) {
  vi.stubEnv("NODE_ENV", env);
  vi.resetModules();
  return import("../../src/utils/errors.js");
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe("what an error's stack costs", () => {
  it("production: a refusal has none, a defect keeps its own, and the limit is restored", async () => {
    const limit = Error.stackTraceLimit;
    const { ArcError, NotFoundError, ServiceUnavailableError, UnauthorizedError } =
      await load("production");
    for (const refusal of [
      new NotFoundError("Store"),
      new UnauthorizedError(),
      new ServiceUnavailableError(),
    ]) {
      expect(refusal.stack).not.toContain("\n    at ");
      expect(refusal.message).not.toBe("");
    }
    expect(new ArcError("broken").stack).toContain("refusal-stack.test.ts");
    expect(new ArcError("gateway", { statusCode: 502 }).stack).toContain("refusal-stack.test.ts");
    expect(Error.stackTraceLimit).toBe(limit);
  });

  it("development: a refusal names itself and points at the caller first", async () => {
    const { NotFoundError } = await load("development");
    const [header, frame] = (new NotFoundError("Store").stack ?? "").split("\n");
    expect(header).toBe("NotFoundError: Store not found");
    expect(frame).toContain("refusal-stack.test.ts");
  });
});
