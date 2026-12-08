import { describe, expect, it } from "vitest";
import { defineResource } from "../../src/core/defineResource.js";
import { createApp } from "../../src/factory/createApp.js";
import { allowPublic, buildRouteManifest } from "../../src/permissions/index.js";
import { ResourceRegistry } from "../../src/registry/ResourceRegistry.js";

/**
 * `buildRouteManifest`: every `METHOD /path` the registry mounts, one spelling each, so a client hides a
 * control whose route the host does not serve instead of calling it and getting a 404. Both spine matrix
 * factories publish it, so their lists cannot drift.
 */
describe("buildRouteManifest", () => {
  const registry = new ResourceRegistry();
  registry.register(
    defineResource({
      name: "till-report",
      prefix: "/till",
      tenantField: false,
      crud: false,
      routes: [
        {
          method: "GET",
          path: "/",
          permissions: allowPublic(),
          handler: async () => ({ data: [] }),
        },
        {
          method: "GET",
          path: "/shifts/:shiftId/report",
          permissions: allowPublic(),
          handler: async () => ({ data: {} }),
        },
      ],
    }),
  );

  it("lists the routes the registry mounts, sorted, trailing slash dropped", () => {
    expect(buildRouteManifest(registry)).toEqual(["GET /till", "GET /till/shifts/:shiftId/report"]);
  });

  it("lists no CRUD slot a routes-only resource does not mount", () => {
    const manifest = buildRouteManifest(registry);
    expect(manifest).not.toContain("POST /till");
    expect(manifest).not.toContain("GET /till/:id");
  });

  it("refuses a registry that cannot enumerate its routes: an empty list would read as 'serves nothing'", () => {
    expect(() => buildRouteManifest({ getAll: () => [] } as never)).toThrow(/enumerate/);
  });

  it("lists a customRoutesOnly resource: the shorthand never drops a served route from the registry", async () => {
    const route = { permissions: allowPublic(), handler: async () => ({ ok: true }) };
    const app = await createApp({
      underPressure: false,
      auth: false,
      logger: false,
      resources: [
        defineResource({
          name: "store",
          prefix: "/stores",
          customRoutesOnly: true,
          routes: [{ method: "GET", path: "/:slug", ...route }],
        }),
        defineResource({
          name: "probe",
          prefix: "/probe",
          customRoutesOnly: true,
          skipRegistry: true,
          routes: [{ method: "GET", path: "/", ...route }],
        }),
      ],
    });
    await app.ready();
    const manifest = buildRouteManifest(app.arc.registry);
    await app.close();
    expect(manifest).toContain("GET /stores/:slug");
    // An explicit skipRegistry is still an opt-out.
    expect(manifest).not.toContain("GET /probe");
  });
});
