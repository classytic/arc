/**
 * `arc describe <entry> [resource] [--json|--pretty|--text]`: the `arc-describe/v2` projection of
 * the resources (and modules) an entry exports, without booting them. `--text` is the human view
 * `arc introspect` prints.
 *
 * @example
 * ```bash
 * arc describe ./src/resources.js --json
 * arc describe ./src/resources.js product
 * arc describe ./src/resources.js --text
 * ```
 */

import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { ResourceDefinition } from "../../core/defineResource.js";
import { evaluateModuleInvariants } from "../../factory/module/invariants.js";
import type { ArcModule } from "../../factory/module/types.js";
import type { DESCRIBE_SCHEMA, DescribedResourceV2 } from "../../integrations/mcp/describeV2.js";
import type { AnyRecord } from "../../types/index.js";

interface EventCatalogEntry {
  name: string;
  version: number;
  description?: string;
  hasSchema: boolean;
  schemaFields: string[];
  requiredFields: string[];
}

interface DescribeStats {
  totalResources: number;
  totalRoutes: number;
  totalOperations: number;
  totalEvents: number;
  totalCatalogedEvents: number;
  totalFields: number;
  totalActions: number;
  totalAggregations: number;
  presetUsage: Record<string, number>;
  pipelineSteps: number;
}

interface DescribeOutput {
  $schema: typeof DESCRIBE_SCHEMA;
  generatedAt: string;
  resources: DescribedResourceV2[];
  /** Modules exported by the entry file that declare `facts` or `invariants`. */
  modules?: DescribedModule[];
  eventCatalog?: EventCatalogEntry[];
  stats: DescribeStats;
}

/** A module's facts and the result of each invariant — evaluated without booting anything. */
export interface DescribedModule {
  name: string;
  facts: Record<string, unknown>;
  invariants: { code: string; fix: string; ok: boolean; reason?: string }[];
}

/**
 * Facts and invariant results for the modules given — the same evaluation boot runs, with the
 * same cross-module `all` map (limited to these modules). Pure: nothing is booted.
 */
export function describeModules(
  modules: readonly Pick<ArcModule, "name" | "facts" | "invariants">[],
): DescribedModule[] {
  const results = evaluateModuleInvariants(modules);
  return modules.map((m) => ({
    name: m.name,
    facts: { ...(m.facts ?? {}) },
    invariants: results
      .filter((r) => r.module === m.name)
      .map(({ code, fix, ok, reason }) => ({ code, fix, ok, ...(reason ? { reason } : {}) })),
  }));
}

/** A constructed module object (not a thunk) that declares facts or invariants. */
function isDescribableModule(value: unknown): value is ArcModule {
  if (!value || typeof value !== "object" || "_registryMeta" in value) return false;
  const v = value as Record<string, unknown>;
  return typeof v.name === "string" && (v.facts !== undefined || Array.isArray(v.invariants));
}

/** The `--text` view: one block per resource, one line per operation. */
function renderText(output: DescribeOutput): string {
  const lines = [`${output.resources.length} resource(s)`, ""];
  output.resources.forEach((r, i) => {
    lines.push(`${i + 1}. ${r.name} (${r.prefix})`);
    if (r.module) lines.push(`   module: ${r.module}`);
    if (r.presets.length > 0) lines.push(`   presets: ${r.presets.join(", ")}`);
    const tf = r.tenancy.tenantField;
    if (tf !== undefined) {
      lines.push(`   tenantField: ${tf === false ? "false (company-wide)" : tf}`);
    }
    for (const op of r.operations) {
      const where = op.http ? `${op.http.method} ${op.http.path}` : "(mcp only)";
      const perm = op.permission
        ? op.permission.roles
          ? `${op.permission.type}(${op.permission.roles.join(", ")})`
          : op.permission.type
        : "ungated";
      const via = [op.transports.http && "http", op.transports.mcp && `mcp:${op.tool}`]
        .filter(Boolean)
        .join(" ");
      const key = op.idempotency?.required ? " key-required" : "";
      lines.push(`   ${op.id.padEnd(28)} ${where.padEnd(36)} ${perm}${key} [${via}]`);
    }
    lines.push("");
  });
  for (const m of output.modules ?? []) {
    const failed = m.invariants.filter((inv) => !inv.ok).map((inv) => inv.code);
    lines.push(`module ${m.name}: ${failed.length > 0 ? `failing ${failed.join(", ")}` : "ok"}`);
  }
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// CLI Entry
// ---------------------------------------------------------------------------

export async function describe(args: string[]): Promise<void> {
  try {
    // Parse flags
    const flags = new Set(args.filter((a) => a.startsWith("--")));
    const positional = args.filter((a) => !a.startsWith("--"));
    const pretty =
      flags.has("--pretty") || (!flags.has("--json") && (process.stdout.isTTY ?? true));
    const filterResource = positional[1]; // optional resource name filter

    const entryPath = positional[0];
    if (!entryPath) {
      // Usage on stderr and exit 1: an empty stdout with exit 0 reads as "zero resources".
      console.error(
        [
          "Usage: arc describe <entry-file> [resource-name] [--json] [--pretty] [--text]\n",
          "Outputs the arc-describe/v2 projection for AI agents (--text: the human view).\n",
          "Options:",
          "  --json     Output compact JSON (default if piped)",
          "  --pretty   Output formatted JSON (default if terminal)",
          "  --text     Output a human-readable summary (what `arc introspect` prints)",
          "\nExamples:",
          "  arc describe ./src/resources.js",
          "  arc describe ./src/resources.js product",
          "  arc describe ./src/resources.js --json | jq .",
        ].join("\n"),
      );
      process.exitCode = 1;
      return;
    }

    // Dynamically import user's entry file (pathToFileURL needed for Windows)
    const entryFileUrl = pathToFileURL(resolve(process.cwd(), entryPath)).href;
    const entryModule = await import(entryFileUrl);

    // Collect ResourceDefinition objects and EventRegistry instances
    // Also handles arrays of resources (e.g. `export const resources = [r1, r2]`)
    const resources: ResourceDefinition[] = [];
    let eventRegistry:
      | {
          catalog: () => ReadonlyArray<{
            name: string;
            version: number;
            description?: string;
            schema?: Record<string, unknown>;
          }>;
        }
      | undefined;

    function tryCollect(value: unknown): void {
      if (
        value &&
        typeof value === "object" &&
        "name" in value &&
        "_registryMeta" in value &&
        "toPlugin" in value
      ) {
        resources.push(value as ResourceDefinition);
      }
    }

    function tryCollectRegistry(value: unknown): void {
      if (
        value &&
        typeof value === "object" &&
        "catalog" in value &&
        "register" in value &&
        "validate" in value &&
        typeof (value as Record<string, unknown>).catalog === "function"
      ) {
        eventRegistry = value as typeof eventRegistry;
      }
    }

    // Modules: only constructed objects. A thunk or `() => import(...)` is not run — describe
    // never executes host code beyond importing the entry file.
    const modules: ArcModule[] = [];
    const tryCollectModule = (value: unknown): void => {
      if (isDescribableModule(value) && !modules.includes(value)) modules.push(value);
    };

    for (const exported of Object.values(entryModule)) {
      if (Array.isArray(exported)) {
        exported.forEach(tryCollect);
        exported.forEach(tryCollectModule);
      } else {
        tryCollect(exported);
        tryCollectRegistry(exported);
        tryCollectModule(exported);
      }
    }

    if (resources.length === 0 && modules.length === 0) {
      throw new Error(
        "No resource definitions found in entry file.\nMake sure your file exports defineResource() results:\n  export const productResource = defineResource({ ... });",
      );
    }

    // Filter to single resource if requested
    const filtered = filterResource
      ? resources.filter((r) => r.name === filterResource)
      : resources;

    if (filterResource && filtered.length === 0) {
      throw new Error(
        `Resource '${filterResource}' not found.\nAvailable: ${resources.map((r) => r.name).join(", ")}`,
      );
    }

    // Loaded here, not at module top: the projection builds MCP tools, which need zod (an optional peer).
    const { DESCRIBE_SCHEMA: schemaId, describeResourceV2 } = await import(
      "../../integrations/mcp/describeV2.js"
    ).catch((err: unknown) => {
      throw new Error(
        `arc describe needs zod (an optional peer of @classytic/arc) to project operations: install zod. (${err instanceof Error ? err.message : String(err)})`,
      );
    });
    const described = filtered.map((r) => {
      const module = (r._registryMeta as AnyRecord | undefined)?.module as string | undefined;
      return describeResourceV2(r, module ? { module } : {});
    });

    // Compute stats
    const presetCounts: Record<string, number> = {};
    let totalPipelineSteps = 0;
    let totalFields = 0;

    for (const res of described) {
      for (const preset of res.presets) {
        presetCounts[preset] = (presetCounts[preset] ?? 0) + 1;
      }
      if (res.pipeline) {
        totalPipelineSteps +=
          res.pipeline.guards.length +
          res.pipeline.transforms.length +
          res.pipeline.interceptors.length;
      }
      if (res.fields) {
        totalFields += Object.keys(res.fields).length;
      }
    }

    // Build event catalog from registry (if found)
    let eventCatalog: EventCatalogEntry[] | undefined;
    if (eventRegistry) {
      const raw = eventRegistry.catalog();
      eventCatalog = raw.map((e) => ({
        name: e.name,
        version: e.version,
        description: e.description,
        hasSchema: !!e.schema,
        schemaFields: e.schema?.properties
          ? Object.keys(e.schema.properties as Record<string, unknown>)
          : [],
        requiredFields: (e.schema?.required as string[]) ?? [],
      }));
    }

    const output: DescribeOutput = {
      $schema: schemaId,
      generatedAt: new Date().toISOString(),
      resources: described,
      ...(modules.length > 0 ? { modules: describeModules(modules) } : {}),
      ...(eventCatalog?.length ? { eventCatalog } : {}),
      stats: {
        totalResources: described.length,
        totalRoutes: described.reduce((sum, r) => sum + r.routes.length, 0),
        totalOperations: described.reduce((sum, r) => sum + r.operations.length, 0),
        totalEvents: described.reduce((sum, r) => sum + r.events.length, 0),
        totalCatalogedEvents: eventCatalog?.length ?? 0,
        totalFields,
        totalActions: described.reduce((sum, r) => sum + r.actions.length, 0),
        totalAggregations: described.reduce((sum, r) => sum + r.aggregations.length, 0),
        presetUsage: presetCounts,
        pipelineSteps: totalPipelineSteps,
      },
    };

    if (flags.has("--text")) {
      console.log(renderText(output));
      return;
    }
    console.log(pretty ? JSON.stringify(output, null, 2) : JSON.stringify(output));
  } catch (error: unknown) {
    if (error instanceof Error) throw error;
    throw new Error(String(error));
  }
}
