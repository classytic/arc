/**
 * Run every composed module's `onDataReset` arm, in composition order — the in-memory half of a
 * test reset. The data half is the database factory's `reset()`; `ModuleTestApp.reset()` runs
 * both. A host that owns its database lease calls this after emptying it.
 *
 * Every hook runs even when one throws; the reset then fails naming each module that threw, so a
 * cache left holding the previous file's state cannot pass as a clean start.
 */
import type { FastifyInstance } from "fastify";

export async function resetAppData(app: FastifyInstance): Promise<void> {
  const modules = app.arc?.moduleDefinitions ?? [];
  const failures: string[] = [];
  for (const mod of modules) {
    if (!mod.onDataReset) continue;
    try {
      await mod.onDataReset(app);
    } catch (err) {
      failures.push(`${mod.name}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (failures.length > 0) {
    throw new Error(`[arc-testing] onDataReset failed — ${failures.join("; ")}`);
  }
}
