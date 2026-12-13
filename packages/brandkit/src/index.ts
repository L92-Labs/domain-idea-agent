/**
 * @domain-idea-agent/brandkit — pure brand-kit derivation helpers shared
 * between apps/api (server) and apps/web (client).
 *
 * Contains ONLY deterministic, dependency-free transforms of an LLM-authored
 * `BrandKit`:
 *   - tokens (tokens.css + tokens.json)
 *   - SVG mark exports (recolored / mono / inverse / favicon)
 *
 * No Cloudflare bindings, no LLM, no I/O. The same input always yields the same
 * output. The web app uses these to re-derive tokens + assets for a user-
 * selected palette option WITHOUT a server round-trip (Phase B — brand-kit
 * palette options).
 *
 * Mirrors the apps/api/src/core/brandkit/{tokens,exports}.ts source verbatim —
 * the API package re-exports from here so server-side imports keep working, and
 * the web imports directly so palette switching is instant + free.
 */

export {
  buildTokens,
  buildTokensCss,
  buildTokensJson,
} from "./tokens";
export {
  buildDeterministicAssets,
  isValidSvg,
  paintAll,
} from "./exports";
