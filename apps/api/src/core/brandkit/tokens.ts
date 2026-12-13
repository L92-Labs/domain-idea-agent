/**
 * Re-export the deterministic design-token builders from the shared
 * `@domain-idea-agent/brandkit` package (Phase B — palette options: the web
 * client imports the same pure helpers so switching palettes is instant +
 * free, with no server round-trip).
 *
 * The canonical implementation lives in
 * packages/brandkit/src/tokens.ts; this file keeps the historical
 * apps/api/src/core/brandkit/tokens.ts import path stable for the
 * orchestrator, the route, and the tests.
 */
export {
  buildTokens,
  buildTokensCss,
  buildTokensJson,
} from "@domain-idea-agent/brandkit";
