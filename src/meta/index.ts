/**
 * `@classytic/arc/meta`: arc's own vocabulary as data, for tools and agents. Deprecated and
 * removed spellings, and the error catalog. No runtime behaviour.
 */

export {
  ARC_DEPRECATIONS,
  ARC_REMOVALS,
  type ArcApiScope,
  type ArcDeprecation,
  type ArcDeprecationId,
  type ArcRemoval,
  type ArcRemovalId,
} from "./apiChanges.js";
export {
  ARC_ERROR_CATALOG,
  ARC_OTHER_ERRORS,
  ARC_WIRE_ERRORS,
  type ArcCatalogCode,
  type ArcErrorEntry,
  type ArcErrorKind,
  ERROR_DOCS_PATH,
  errorDocAnchor,
} from "./errorCatalog.js";
export { renderApiChanges, renderErrorReference, renderRemovals } from "./renderDocs.js";
