/**
 * Declare a custom route outside the resource literal and keep the handler's input typed.
 *
 * `ctx.body`, `ctx.query` and `ctx.params` are the `z.output` of the route's zod schema slots;
 * spread `routeInput({ ... })` so the preHandler parses the request into that output. A slot
 * that is absent or plain JSON Schema keeps the untyped context. Runtime identity.
 *
 * @example
 * ```ts
 * const addNote = defineRoute({
 *   method: "POST", path: "/:id/notes", permissions: requireAuth(),
 *   ...routeInput({ body: z.strictObject({ text: z.string() }) }),
 *   handler: async (ctx) => ({ data: await notes.add(ctx.params.id, ctx.body.text) }),
 * });
 * ```
 */

import type { z } from "zod";
import type { IControllerResponse, IRequestContext } from "../types/handlers.js";
import type { RouteDefinition } from "../types/resource/routes.js";
import type { RouteInputSlots } from "./routeInput.js";

/** The parsed type of slot `K`: `z.output` of a zod schema, else `Fallback`. */
type SlotOutput<S, K extends string, Fallback> = S extends { readonly [P in K]: infer T }
  ? T extends z.ZodType
    ? z.output<T>
    : Fallback
  : Fallback;

/** The handler context of a route whose schema slots are `S`. */
export type RouteContext<S> = Omit<IRequestContext, "body" | "query" | "params"> & {
  body: SlotOutput<S, "body", unknown>;
  query: SlotOutput<S, "querystring", Record<string, unknown>>;
  params: SlotOutput<S, "params", Record<string, string>>;
};

/** What {@link defineRoute} accepts: a pipeline route with a function `handler`. */
export type DefineRouteConfig<S extends RouteInputSlots> = Omit<
  RouteDefinition,
  "schema" | "handler" | "rawHandler" | "controllerMethod" | "streamResponse" | "mcpHandler"
> & {
  readonly schema?: S;
  readonly handler: (ctx: RouteContext<S>) => Promise<IControllerResponse>;
};

export function defineRoute<S extends RouteInputSlots = RouteInputSlots>(
  route: DefineRouteConfig<S>,
): RouteDefinition;
export function defineRoute(route: RouteDefinition): RouteDefinition {
  return route;
}
