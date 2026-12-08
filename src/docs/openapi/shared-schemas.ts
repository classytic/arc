/**
 * Every schema definition an operation carries is lifted into `components.schemas`, and its
 * `$ref`s point there. Zod emits a definition per schema registered with `.meta({ id })`, so one
 * id is one component, referenced from every operation that uses it. Metadata `examples` is
 * written as OpenAPI 3.0's `example`.
 */

import { arcLog } from "../../logger/index.js";
import { definitionsOf, rewriteLocalRefs, withoutDefinitions } from "../../utils/schemaRefs.js";
import type { OpenApiSpec, PathItem, SchemaObject } from "./types.js";

type Json = Record<string, unknown>;

const log = arcLog("openapi");

const isRecord = (v: unknown): v is Json =>
  v !== null && typeof v === "object" && !Array.isArray(v);

/** Values that are data, not schemas: never walked. */
const DATA_KEYS = new Set(["default", "enum", "const", "example", "examples"]);

const componentRef = (name: string) => `#/components/schemas/${name}`;

class ComponentPool {
  readonly schemas: Record<string, unknown>;
  private anonymous = 0;

  constructor(initial: Record<string, unknown>) {
    this.schemas = { ...initial };
  }

  private freeName(base: string): string {
    let n = 2;
    while (`${base}_${n}` in this.schemas) n++;
    return `${base}_${n}`;
  }

  /** Lift the definitions of `node` (and of everything under it) into the pool. */
  lift(node: unknown): unknown {
    if (Array.isArray(node)) return node.map((item) => this.lift(item));
    if (!isRecord(node)) return node;
    const defs = definitionsOf(node);
    const own = defs ? this.liftOwn(node, defs) : node;
    const out: Json = {};
    for (const [key, value] of Object.entries(own)) {
      out[key] = DATA_KEYS.has(key) ? value : this.lift(value);
    }
    if (Array.isArray(out.examples) && out.examples.length > 0 && !("example" in out)) {
      out.example = out.examples[0];
      delete out.examples;
    }
    return out;
  }

  /** Name each definition, rewrite the refs to the component, and register the components. */
  private liftOwn(node: Json, defs: Json): Json {
    const names: Record<string, string> = {};
    for (const key of Object.keys(defs)) {
      names[key] = key.startsWith("__schema") ? `AnonymousSchema${++this.anonymous}` : key;
    }
    for (;;) {
      const rewrite = (key: string) =>
        key in names ? componentRef(names[key] as string) : undefined;
      const lifted: Record<string, unknown> = {};
      for (const [key, def] of Object.entries(defs)) {
        lifted[key] = this.lift(rewriteLocalRefs(def, rewrite));
      }
      const clash = Object.keys(defs).find((key) => {
        const name = names[key] as string;
        return (
          name in this.schemas && JSON.stringify(this.schemas[name]) !== JSON.stringify(lifted[key])
        );
      });
      if (clash === undefined) {
        for (const [key, schema] of Object.entries(lifted))
          this.schemas[names[key] as string] = schema;
        return rewriteLocalRefs(withoutDefinitions(node), rewrite);
      }
      const renamed = this.freeName(names[clash] as string);
      log.warn(
        `Two different schemas share the id "${names[clash]}"; documenting the second as "${renamed}". ` +
          "Give each schema its own `.meta({ id })`.",
      );
      names[clash] = renamed;
    }
  }
}

/** Point a ref left without its definitions (a copied `properties` bag) at the component it names. */
function resolveStrays<T>(node: T, schemas: Record<string, unknown>): T {
  return rewriteLocalRefs(node, (key) => (key in schemas ? componentRef(key) : undefined));
}

/** The spec with every operation-local definition shared through `components.schemas`. */
export function shareSchemaComponents(spec: OpenApiSpec): OpenApiSpec {
  // Seeded with the declared components, so an id that names one of them is a clash, not an overwrite.
  const pool = new ComponentPool(spec.components.schemas);
  for (const [name, schema] of Object.entries(spec.components.schemas)) {
    pool.schemas[name] = pool.lift(schema);
  }
  const paths = pool.lift(spec.paths) as Record<string, PathItem>;
  return {
    ...spec,
    paths: resolveStrays(paths, pool.schemas),
    components: {
      ...spec.components,
      schemas: resolveStrays(pool.schemas, pool.schemas) as Record<string, SchemaObject>,
    },
  };
}
