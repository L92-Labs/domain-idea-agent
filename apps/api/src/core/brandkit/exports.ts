/**
 * Re-export the deterministic SVG mark-export builders from the shared
 * `@domain-idea-agent/brandkit` package (Phase B — palette options: the web
 * client imports the same pure helpers so switching palettes is instant +
 * free, with no server round-trip).
 *
 * The canonical implementation lives in
 * packages/brandkit/src/exports.ts; this file keeps the historical
 * apps/api/src/core/brandkit/exports.ts import path stable for the
 * orchestrator, the route, and the tests.
 */
export {
  buildDeterministicAssets,
  isValidSvg,
  paintAll,
} from "@domain-idea-agent/brandkit";
