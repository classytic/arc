/**
 * Local JSON Schema `$ref`s (`#/definitions/<key>`, `#/$defs/<key>`): find a schema's definitions
 * and rewrite the refs that point at them. Zod emits these for a schema registered with an `id`.
 */

type Json = Record<string, unknown>;

const LOCAL_REF = /^#\/(?:definitions|\$defs)\/(.+)$/;

const isRecord = (v: unknown): v is Json =>
  v !== null && typeof v === "object" && !Array.isArray(v);

/** The definition key a local `$ref` names, or `undefined` for any other ref. */
export function localRefKey(ref: unknown): string | undefined {
  return typeof ref === "string" ? LOCAL_REF.exec(ref)?.[1] : undefined;
}

/** A schema's own definitions (`definitions` and `$defs` merged), or `undefined` when it has none. */
export function definitionsOf(schema: unknown): Json | undefined {
  if (!isRecord(schema)) return undefined;
  const merged = {
    ...(isRecord(schema.definitions) ? schema.definitions : {}),
    ...(isRecord(schema.$defs) ? schema.$defs : {}),
  };
  return Object.keys(merged).length > 0 ? merged : undefined;
}

/** `schema` without its `definitions` / `$defs` keys. */
export function withoutDefinitions(schema: Json): Json {
  const { definitions: _d, $defs: _defs, ...rest } = schema;
  return rest;
}

/**
 * A copy of `node` with every local `$ref` whose key `rewrite` maps replaced by the returned ref.
 * Keys `rewrite` returns `undefined` for are left as they are.
 */
export function rewriteLocalRefs<T>(node: T, rewrite: (key: string) => string | undefined): T {
  if (Array.isArray(node)) return node.map((item) => rewriteLocalRefs(item, rewrite)) as T;
  if (!isRecord(node)) return node;
  const out: Json = {};
  for (const [key, value] of Object.entries(node)) {
    const target = key === "$ref" ? localRefKey(value) : undefined;
    const next = target === undefined ? undefined : rewrite(target);
    out[key] = next ?? rewriteLocalRefs(value, rewrite);
  }
  return out as T;
}

/** Every local definition key referenced anywhere under `node`. */
export function referencedKeys(node: unknown, into = new Set<string>()): Set<string> {
  if (Array.isArray(node)) {
    for (const item of node) referencedKeys(item, into);
  } else if (isRecord(node)) {
    for (const [key, value] of Object.entries(node)) {
      const target = key === "$ref" ? localRefKey(value) : undefined;
      if (target !== undefined) into.add(target);
      else referencedKeys(value, into);
    }
  }
  return into;
}
