/**
 * The `describe` projection of a bare resource (no CRUD, no pipeline, no field permissions),
 * for a hand-built `RegistryEntry` fixture that sets the raw registry fields itself.
 */

import { defineResource } from "../../src/core/defineResource.js";
import { type DescribedResource, describeResource } from "../../src/registry/describe.js";

export function describedStub(name: string, prefix: string): DescribedResource {
  return describeResource(defineResource({ name, prefix, skipValidation: true, crud: false }));
}
