import {
  mcpBrandKitInputSchema,
  mcpCheckInputSchema,
  mcpLogoInputSchema,
  mcpNamespaceInputSchema,
  mcpSuggestInputSchema,
  mcpWatchInputSchema,
} from "@domain-idea-agent/schemas";

/**
 * M3.1 — MCP tool metadata: the ordered tool names, their descriptions, and
 * their Zod input shapes (the raw shapes the MCP SDK consumes).
 *
 * Extracted into its own module (no imports from handlers/app/routes) so:
 *   - the snapshot GENERATOR (test/mcp-snapshots.gen.test.ts, Node pool) can
 *     register the tools with STUB handlers and produce the wire JSON Schema
 *     without dragging in `cloudflare:sockets` (which the availability index
 *     imports and which only resolves inside the Workers runtime);
 *   - the live registerMcpTools (cloudflare pool) and the generator both
 *     source these from one place, so a tool added here appears identically in
 *     both the live tools/list and the committed snapshots.
 *
 * Keep this list in lockstep with registerMcpTools' server.tool() calls — the
 * snapshot parity test fails if the two diverge.
 */

/** Ordered tool names — snapshot ordering + the exact-count tool-list assertion. */
export const MCP_TOOL_NAMES = [
  "suggest_domains",
  "check_availability",
  "check_namespace",
  "watch_domain",
  "generate_logo",
  "derive_brand_kit",
] as const;

/** Tool name → single-line description, for docs + snapshot headers. */
export const MCP_TOOL_DESCRIPTIONS = {
  suggest_domains:
    "Generate ranked domain name candidates for an idea (explore mode by default; professional mode requires a Pro API key). Optional `direction` (one short phrase) steers the theme/tone of generation — write concrete, feature-focused briefs; avoid theme words the idea does not mean. Returns one row per unique name with a ranked tlds[] array, scores, enrichment badges, and an advisory verdict.",
  check_availability:
    "Check whether one or more fully-qualified domain names are available to register. Returns per-domain availability, price, source, and reason.",
  check_namespace:
    "Check whether a bare name is already taken across builder-namespace registries (github, npm, pypi, docker, ...). Returns per-source availability.",
  watch_domain:
    "Add a domain to the authenticated caller's watchlist. The 6h cron re-checks availability and emails the owner on a taken-to-available transition.",
  generate_logo:
    "Generate monochrome vector logo candidates (Recraft AI) for a brand name. Returns distinct concepts as SVG text (monogram, abstract symbol, geometric mark): up to 3 per call for free callers (shared daily budget), up to 6 with a Pro key, which also gets higher rate limits.",
  derive_brand_kit:
    "Derive a tailored brand kit (palette/typography/voice/tagline/positioning) for a name via the Kimi LLM. Set fast=true for 2 palette directions (~2x faster — use when the calling client has tight read timeouts); default is 8 directions. Optionally pass a selected markSvg to also get deterministic SVG exports (recolored mark, mono, inverse, favicon). Returns tokens.css/json + brand.md.",
} as const;

/**
 * Tool name → its Zod raw shape (the `paramsSchema` arg to `server.tool`).
 * Centralized so the generator and registerMcpTools cannot disagree on the
 * input contract.
 */
export const MCP_TOOL_INPUT_SHAPES = {
  suggest_domains: mcpSuggestInputSchema.shape,
  check_availability: mcpCheckInputSchema.shape,
  check_namespace: mcpNamespaceInputSchema.shape,
  watch_domain: mcpWatchInputSchema.shape,
  generate_logo: mcpLogoInputSchema.shape,
  derive_brand_kit: mcpBrandKitInputSchema.shape,
} as const;
