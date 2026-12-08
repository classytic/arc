/**
 * Derive a resource's client-facing types from its definition: `InferResource<typeof r>`.
 *
 * `defineResource` records what it reads off the literal as `ResourceDefinition`'s second type
 * argument, which no member uses: tsc measures it independent, so two resources stay mutually
 * assignable (an array of them infers one element type) while `infer` still reads it back. Only
 * derived types are recorded, never the raw config, so a declaration file can name every one.
 * Input types are the zod INPUT (a `.default()` field is optional); a slot without a zod schema
 * falls back to `Partial<doc>` (create/update) or `Record<string, unknown>` (an action).
 */

import type * as z4 from "zod/v4/core";
import type { ActionsMap } from "../types/resource/actions.js";
import type { ResourceDefinition } from "./defineResource/ResourceDefinition.js";

/** A `defineResource` result declared with an `actions` literal: `actions` is the exact captured map. */
export interface ResourceWithActions<TDoc, TDeclaration, TActions extends ActionsMap>
  extends ResourceDefinition<TDoc, TDeclaration> {
  readonly actions: TActions;
}

/** What `defineResource` derived from the declaration. */
export interface ResourceDeclaration<
  TDoc = unknown,
  TName extends string = string,
  TPath extends string = string,
  TCreate = unknown,
  TUpdate = unknown,
  TActions = unknown,
> {
  readonly doc: TDoc;
  readonly name: TName;
  readonly path: TPath;
  readonly create: TCreate;
  readonly update: TUpdate;
  readonly actions: TActions;
}

/** The declaration of a resource with this document, name, path, CRUD schemas and actions map. */
export type DeclarationOf<TDoc, TName extends string, TPath extends string, TSchemas, TActions> =
  // Resolved through a conditional so a declaration file prints the result, not these raw arguments.
  ResourceDeclaration<
    TDoc,
    TName,
    TPath,
    BodyInput<TSchemas, "create", Partial<TDoc>>,
    BodyInput<TSchemas, "update", Partial<TDoc>>,
    InferActions<TActions>
  > extends infer D
    ? D
    : never;

/** Whole names `pluralize` answers from a word list (irregular, uncountable, Latin -us). */
type ListedWord =
  | "person"
  | "child"
  | "man"
  | "woman"
  | "mouse"
  | "goose"
  | "tooth"
  | "foot"
  | "ox"
  | "datum"
  | "medium"
  | "index"
  | "matrix"
  | "vertex"
  | "criterion"
  | "sheep"
  | "fish"
  | "deer"
  | "series"
  | "species"
  | "money"
  | "rice"
  | "information"
  | "equipment"
  | "media"
  | "data"
  | "cactus"
  | "stimulus"
  | "focus"
  | "fungus"
  | "nucleus"
  | "syllabus"
  | "radius"
  | "alumnus"
  | "terminus"
  | "bacillus";

/**
 * `pluralize` (src/utils/pluralize.ts) where its suffix rules decide; `string` wherever a word list
 * does (listed words, -o, -f, -fe, -is, -z), so the type never names a path the runtime does not mount.
 */
type EnglishPlural<N extends string> =
  Lowercase<N> extends ListedWord
    ? string
    : N extends `${string}${"o" | "f" | "fe" | "is" | "z"}`
      ? string
      : N extends `${string}${"a" | "e" | "i" | "o" | "u"}y`
        ? `${N}s`
        : N extends `${infer Head}y`
          ? `${Head}ies`
          : N extends `${string}${"s" | "x" | "ch" | "sh"}`
            ? `${N}es`
            : `${N}s`;

/** The mount path: an explicit `prefix`, else the plural of the name; `string` when it is not a literal. */
export type ResourcePath<TName extends string, TPrefix extends string> = [TPrefix] extends [never]
  ? string extends TName
    ? string
    : EnglishPlural<TName> extends string
      ? string extends EnglishPlural<TName>
        ? string
        : `/${EnglishPlural<TName>}`
      : never
  : TPrefix;

/** `z.input` of a zod schema, without the `action` discriminator arc owns; else `Fallback`. */
type WireInput<S, Fallback> = [Exclude<S, undefined>] extends [never]
  ? Fallback
  : [Exclude<S, undefined>] extends [infer Z extends z4.$ZodType]
    ? "action" extends keyof z4.input<Z>
      ? Omit<z4.input<Z>, "action">
      : z4.input<Z>
    : Fallback;

/** The body a CRUD slot accepts, from `customSchemas` written inline or spread from `crudInput`. */
type BodyInput<TSchemas, K extends string, Fallback> = TSchemas extends {
  readonly [P in K]?: { readonly body?: infer B };
}
  ? WireInput<B, Fallback>
  : Fallback;

/** `false` only for an action declared `id: false`. */
type RequiresId<E> = E extends (...args: never[]) => unknown
  ? true
  : "id" extends keyof E
    ? E extends { readonly id?: infer I }
      ? [Exclude<I, undefined>] extends [never]
        ? true
        : Exclude<I, undefined>
      : true
    : true;

type ActionSchema<E> = E extends (...args: never[]) => unknown
  ? undefined
  : E extends { readonly schema?: infer S }
    ? S
    : undefined;

/** One action's wire input and whether it mounts under `/:id/action`. */
export interface InferredAction<TInput, TRequiresId> {
  input: TInput;
  requiresId: TRequiresId;
}

type InferActions<A> = A extends ActionsMap
  ? {
      [K in keyof A as string extends K ? never : K]: InferredAction<
        WireInput<ActionSchema<A[K]>, Record<string, unknown>>,
        RequiresId<A[K]>
      >;
    }
  : Record<never, never>;

/** `{ name, path, doc, create, update, actions }` of a `defineResource` result. */
export type InferResource<R> =
  R extends ResourceWithActions<infer _TDoc, infer D extends ResourceDeclaration, infer _TActions>
    ? Inferred<D>
    : R extends ResourceDefinition<infer _TDoc, infer D extends ResourceDeclaration>
      ? Inferred<D>
      : never;

/** Each reference is matched by name: tsc infers a type argument from a reference, not an intersection. */
type Inferred<D extends ResourceDeclaration> = {
  name: D["name"];
  path: D["path"];
  doc: D["doc"];
  create: D["create"];
  update: D["update"];
  actions: D["actions"];
};
