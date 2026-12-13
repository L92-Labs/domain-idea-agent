/**
 * Curated TLDs, ordered by desirability tier. This is the SINGLE source of truth —
 * scoring.ts derives its tiers from these slices, and the web UI renders them.
 *
 * Kept to ~36: beyond that you burn availability-check quota on TLDs nobody registers.
 */
export const CURATED_TLDS = [
  // — Tier 1: premium, instantly credible
  "com",
  "io",
  "ai",
  "dev",
  "app",

  // — Tier 2: strong tech / startup defaults
  "co",
  "so",
  "sh",
  "me",
  "net",
  "tech",
  "tools",
  "cloud",
  "gg",
  "xyz",

  // — Tier 3: solid niche / semantic
  "org",
  "build",
  "run",
  "codes",
  "systems",
  "network",
  "digital",
  "studio",
  "agency",
  "works",
  "engineering", // (was "labs" — .labs isn't delegated)
  "team",
  "zone",
  "site",
  "online",
  "space",
  "world",
  "one",
  "to",
  "fr",
  "eu",
] as const;

export type CuratedTld = (typeof CURATED_TLDS)[number];

// Tier boundaries — scoring.ts reads these, do not duplicate.
export const TIER_1: readonly string[] = CURATED_TLDS.slice(0, 5);
export const TIER_2: readonly string[] = CURATED_TLDS.slice(5, 15);
export const TIER_3: readonly string[] = CURATED_TLDS.slice(15);

/** API default when a caller passes no tlds constraint. */
export const DEFAULT_SUGGEST_TLDS: CuratedTld[] = [
  "com",
  "io",
  "ai",
  "dev",
  "app",
];

export function tldTierOf(tld: string): 1 | 2 | 3 {
  const t = tld.toLowerCase();
  if (TIER_1.includes(t)) return 1;
  if (TIER_2.includes(t)) return 2;
  return 3;
}

/**
 * What each curated ending signals to a visitor, plus idea keywords that make
 * it a natural fit. `meaning` is user-facing copy; `keywords` feed the pure
 * per-TLD fit score (scoring.ts) — substring-matched against the idea text.
 */
export interface TldSemantics {
  meaning: string;
  keywords?: readonly string[];
}

export const TLD_SEMANTICS: Readonly<Record<string, TldSemantics>> = {
  com: { meaning: "the universal default — credible for anything" },
  io: { meaning: "tech and SaaS staple", keywords: ["tech", "saas", "platform", "data", "api"] },
  ai: {
    meaning: "signals an AI product",
    keywords: ["ai", "artificial intelligence", "machine learning", "ml", "llm", "gpt", "agent"],
  },
  dev: {
    meaning: "made for developer tools",
    keywords: ["developer", "dev tool", "coding", "programmer", "cli", "sdk", "open source"],
  },
  app: { meaning: "says it's an app", keywords: ["app", "mobile", "ios", "android"] },
  co: { meaning: "short company-style alternative to .com", keywords: ["company", "startup"] },
  so: { meaning: "short, brandable suffix" },
  sh: { meaning: "loved for CLI and shell tools", keywords: ["shell", "cli", "script", "terminal"] },
  me: { meaning: "personal brands and portfolios", keywords: ["personal", "portfolio", "individual"] },
  net: { meaning: "classic web/network heritage", keywords: ["network"] },
  tech: { meaning: "literally says tech", keywords: ["tech"] },
  tools: { meaning: "fits utilities and toolkits", keywords: ["tool", "utility"] },
  cloud: { meaning: "cloud and hosting products", keywords: ["cloud", "hosting", "infrastructure"] },
  gg: { meaning: "gaming culture favorite", keywords: ["game", "gaming", "esports", "player"] },
  xyz: { meaning: "modern catch-all, big in web3", keywords: ["web3", "crypto", "blockchain"] },
  org: { meaning: "nonprofits and communities", keywords: ["nonprofit", "community", "open source"] },
  build: { meaning: "makers and construction", keywords: ["build", "maker", "construction"] },
  run: { meaning: "ops, runners, and runtimes", keywords: ["running", "runtime", "devops"] },
  codes: { meaning: "code-centric projects", keywords: ["code"] },
  systems: { meaning: "infrastructure and platforms", keywords: ["system", "infrastructure"] },
  network: { meaning: "networks and communities", keywords: ["network", "community"] },
  digital: { meaning: "digital agencies and products", keywords: ["digital"] },
  studio: { meaning: "creative and design studios", keywords: ["design", "creative", "studio", "art"] },
  agency: { meaning: "client-service agencies", keywords: ["agency", "marketing", "clients"] },
  works: { meaning: "workshops and portfolios" },
  engineering: { meaning: "engineering teams and firms", keywords: ["engineering", "engineer"] },
  team: { meaning: "teams and collaboration", keywords: ["team", "collaboration"] },
  zone: { meaning: "playful destination feel" },
  site: { meaning: "plain website suffix" },
  online: { meaning: "generic online presence" },
  space: { meaning: "creative spaces (and space tech)", keywords: ["space", "workspace"] },
  world: { meaning: "global or immersive products", keywords: ["global", "world"] },
  one: { meaning: "singular, brandable suffix" },
  to: { meaning: "short link-style domains", keywords: ["link", "shortener"] },
  fr: { meaning: "France-focused products", keywords: ["french", "france"] },
  eu: { meaning: "Europe-focused products", keywords: ["europe", "european"] },
};
