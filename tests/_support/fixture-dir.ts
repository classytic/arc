/**
 * A fixture folder a test writes is unique to its process: two vitest runs on one checkout (agents,
 * CI shards) otherwise write, import and delete the same files under each other. Every such folder
 * comes from `runScopedDir`; `tests/factory/fixture-dirs-run-scoped.test.ts` refuses a fixed one.
 */
import { randomUUID } from "node:crypto";
import { join } from "node:path";

/** Unique to this test process; also distinct across worker threads that share a pid. */
export const RUN_ID = `${process.pid}-${randomUUID().slice(0, 8)}`;

/**
 * `<parent>/<name><RUN_ID>`. Keep `parent` where the fixture must live (next to the test when its
 * files import arc by relative path, `node_modules/.cache` when they resolve packages, `tmpdir()`
 * otherwise); the readable `name` stays a prefix, so an assertion on it still holds.
 */
export function runScopedDir(parent: string, name: string): string {
  return join(parent, `${name}${RUN_ID}`);
}
