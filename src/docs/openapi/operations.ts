/**
 * `Operation` factory + permission-annotation helpers.
 *
 * Every path's HTTP-method body comes from `createOperation` —
 * centralized so the security block, x-arc-permission extension,
 * pipeline-step extension, and shared error responses stay in one place.
 *
 * Default error responses ALL reference `ErrorContract` (the canonical
 * wire shape), replacing the legacy `Error` schema. Auth-gated routes
 * pick up `401` + `403`; every operation gets a `500`. Per-method
 * overrides come in via the `extras.responses` slot on each call site.
 */

import type { PermissionCheck } from "../../permissions/types.js";
import type { RegistryEntry } from "../../types/index.js";
import { pluralize } from "../../utils/pluralize.js";
import type { Operation, Response } from "./types.js";

/** A resource's pipeline steps, read from its `describe` projection: guards, then transforms, then interceptors. */
export function pipelineStepsOf(
  resource: RegistryEntry,
): Array<{ type: string; name: string; operations?: string[] }> {
  const pipeline = resource.described.pipeline;
  if (!pipeline) return [];
  return (["guard", "transform", "interceptor"] as const).flatMap((type) =>
    pipeline[`${type}s`].map((step) => ({ type, ...step })),
  );
}

/**
 * Standard error responses that every CRUD route ships. Per-route
 * additions (e.g. 404 on get/update/delete, 409 on create/update) are
 * merged on top via `extras.responses`.
 *
 * @internal
 */
export function buildErrorResponses(opts: {
  requiresAuth: boolean;
  permRoles?: readonly string[];
}): Record<string, Response> {
  const responses: Record<string, Response> = {};

  if (opts.requiresAuth) {
    responses["401"] = {
      description: "Authentication required — no valid Bearer token provided",
      content: {
        "application/json": {
          schema: { $ref: "#/components/schemas/ErrorContract" },
        },
      },
    };
    responses["403"] = {
      description: opts.permRoles?.length
        ? `Forbidden — requires one of: ${opts.permRoles.join(", ")}`
        : "Forbidden — insufficient permissions",
      content: {
        "application/json": {
          schema: { $ref: "#/components/schemas/ErrorContract" },
        },
      },
    };
  }

  responses["500"] = {
    description: "Internal server error",
    content: {
      "application/json": {
        schema: { $ref: "#/components/schemas/ErrorContract" },
      },
    },
  };

  return responses;
}

/**
 * Validation / not-found / conflict — appended to specific CRUD
 * operations. Every shape references `ErrorContract`.
 */
export function errorResponse(description: string): Response {
  return {
    description,
    content: {
      "application/json": {
        schema: { $ref: "#/components/schemas/ErrorContract" },
      },
    },
  };
}

/**
 * Create an operation object.
 *
 * @param requiresAuthOverride Override for whether auth is required (used by
 *  custom routes that pass `permissions: allowPublic()` etc., which the
 *  generic `permissions.{operation}` lookup wouldn't find).
 * @param additionalSecurity Extra security alternatives from external
 *  integrations (OR'd with bearerAuth) — e.g. plugin-injected
 *  `apiKeyAuth + orgHeader` combos.
 */
export function createOperation(
  resource: RegistryEntry,
  operation: string,
  summary: string,
  extras: Partial<Operation>,
  requiresAuthOverride?: boolean,
  additionalSecurity: Array<Record<string, string[]>> = [],
): Operation {
  const permissions = resource.permissions || {};
  const operationPermission = (permissions as Record<string, unknown>)[operation];
  const isPublic = (operationPermission as PermissionCheck)?._isPublic === true;
  const _requiredRoles = (operationPermission as PermissionCheck)?._roles;
  const requiresAuth =
    requiresAuthOverride !== undefined
      ? requiresAuthOverride
      : typeof operationPermission === "function" && !isPublic;

  const permAnnotation = describePermissionForOpenApi(operationPermission);

  // Build description with permission + preset info
  const descParts: string[] = [];
  if (permAnnotation) {
    descParts.push(
      `**Permission**: ${
        permAnnotation.type === "public"
          ? permAnnotation.rowFiltered
            ? "Public (row-filtered: a policy narrows which records anyone can see)"
            : "Public"
          : permAnnotation.type === "requireRoles"
            ? `Requires roles: ${(permAnnotation.roles ?? []).join(", ")}${
                permAnnotation.serviceScopes
                  ? `, or an API key with ${permAnnotation.serviceScopes.join(" or ")}`
                  : ""
              }`
            : "Requires authentication"
      }`,
    );
  }
  if (resource.presets && resource.presets.length > 0) {
    descParts.push(`**Presets**: ${resource.presets.join(", ")}`);
  }
  // Pipeline steps that apply to this operation
  const applicableSteps = pipelineStepsOf(resource).filter((s) => {
    if (!s.operations) return true;
    return s.operations.includes(operation);
  });

  // 2.15.5 — `displayName` is the SINGULAR form (CRUD descriptions read
  // correctly without "Get a single shots by ID"). For the list operation
  // alone the summary noun must be plural — pluralize on the way out so the
  // summary reads "List all posts" / "Create new post" / "Get post by ID".
  const summaryNoun = (resource.displayName || resource.name).toLowerCase();
  const finalNoun = operation === "list" ? pluralize(summaryNoun) : summaryNoun;
  const op: Operation = {
    tags: [resource.tag || "Resource"],
    summary: `${summary} ${finalNoun}`,
    operationId: `${resource.name}_${operation}`,
    ...(descParts.length > 0 && { description: descParts.join("\n\n") }),
    ...(requiresAuth && {
      security: [{ bearerAuth: [] }, ...additionalSecurity],
    }),
    ...(permAnnotation && { "x-arc-permission": permAnnotation }),
    ...(applicableSteps.length > 0 && {
      "x-arc-pipeline": applicableSteps.map((s) => ({ type: s.type, name: s.name })),
    }),
    ...(resource.idempotency?.required.some((o) => o === operation) && {
      "x-arc-idempotency": { required: true as const },
    }),
    responses: buildErrorResponses({
      requiresAuth,
      permRoles: permAnnotation?.roles,
    }),
    ...extras,
  };

  // If extras.responses was provided, the spread above replaced the
  // baseline — re-merge so per-route 200/201/etc additions sit alongside
  // the baseline 401/403/500.
  if (extras.responses) {
    op.responses = {
      ...buildErrorResponses({
        requiresAuth,
        permRoles: permAnnotation?.roles,
      }),
      ...extras.responses,
    };
  }

  return op;
}

/**
 * Describe a permission check function for OpenAPI.
 * Extracts role, org role, and team permission metadata from permission
 * functions.
 */
export function describePermissionForOpenApi(check: unknown):
  | {
      type: string;
      roles?: readonly string[];
      orgRoles?: readonly string[];
      serviceScopes?: readonly string[];
      conditional?: true;
      rowFiltered?: true;
    }
  | undefined {
  if (!check || typeof check !== "function") return undefined;

  const fn = check as PermissionCheck & {
    _orgRoles?: readonly string[];
    _orgPermission?: string;
    _teamPermission?: string;
  };

  if (fn._isPublic === true) {
    return fn._rowPolicy ? { type: "public", rowFiltered: true } : { type: "public" };
  }

  const result: {
    type: string;
    roles?: readonly string[];
    orgRoles?: readonly string[];
    serviceScopes?: readonly string[];
    conditional?: true;
  } = {
    type: "requireAuth",
  };

  if (Array.isArray(fn._roles) && fn._roles.length > 0) {
    result.type = "requireRoles";
    result.roles = fn._roles as string[];
  }
  if (Array.isArray(fn._orgRoles) && fn._orgRoles.length > 0) {
    result.orgRoles = fn._orgRoles;
  }
  if (fn._serviceScopes?.length) result.serviceScopes = fn._serviceScopes;
  if (fn._conditional) result.conditional = true;

  return result;
}
