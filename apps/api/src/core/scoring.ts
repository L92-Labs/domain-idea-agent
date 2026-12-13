/**
 * Brandability scoring — pure functions, unit-tested (spec §8, amended Jul 18).
 * The base score is now TLD-INDEPENDENT (one result row per unique name; TLDs
 * are ranked separately within the row via `tldTier` + availability).
 *
 * Score (0–100) =
 *   35% brandability (LLM 0–10) + 25% length
 * + 20% pronounceability + 10% no hyphen/digit + 10% TM-collision (inverse)
 *
 * Crowding (how contested the bare name already is) is derived from the §8b
 * pre-research and used ONLY as a ranking adjustment + badge — it is never
 * folded into the base score (§8b amendment Jul 18).
 *
 * TLD tiers come from the shared CURATED_TLDS slices (single source of truth).
 */
import type { Avail, Crowding } from "@domain-idea-agent/schemas";
import { tldTierOf, TLD_SEMANTICS } from "@domain-idea-agent/schemas";

export const tldTier = tldTierOf;

function lengthScore(name: string): number {
  const n = name.length;
  if (n <= 6) return 25;
  if (n >= 15) return 0;
  return Math.round((25 * (15 - n)) / 9); // 6→25, 15→0 linear
}

function pronounceabilityScore(name: string): number {
  if (!name) return 0;
  const vowels = (name.match(/[aeiou]/g) ?? []).length;
  const ratio = vowels / name.length;
  let s = 10 - Math.abs(ratio - 0.4) * 20; // ideal vowel ratio ~0.4
  const clusters = name.match(/[bcdfghjklmnpqrstvwxyz]{4,}/gi) ?? [];
  s -= clusters.length * 3; // penalize awkward consonant clusters
  return Math.max(0, Math.min(10, s)) * 2; // scale 0–10 → 0–20
}

function cleanlinessScore(name: string): number {
  return /[-0-9]/.test(name) ? 0 : 10;
}

function tmScore(name: string, tmList: Set<string>): number {
  return tmList.has(name.toLowerCase()) ? 0 : 10;
}

export interface ScoreInput {
  name: string;
  brandability: number; // 0–10 from the LLM
  tmList?: Set<string>;
}

export interface ScoreOutput {
  score: number;
  breakdown: Record<string, number>;
}

export function scoreName({ name, brandability, tmList }: ScoreInput): ScoreOutput {
  const b = Math.max(0, Math.min(10, brandability));
  const brandabilityPts = (b / 10) * 35;
  const length = lengthScore(name);
  const pronounceability = pronounceabilityScore(name);
  const clean = cleanlinessScore(name);
  const tm = tmScore(name, tmList ?? new Set());
  const score = Math.round(brandabilityPts + length + pronounceability + clean + tm);
  return {
    score,
    breakdown: {
      brandability: Math.round(brandabilityPts),
      length,
      pronounceability: Math.round(pronounceability),
      clean,
      tm,
    },
  };
}

/**
 * Derive the crowding badge for a name from its pre-research signals.
 *   high    — collision "likely" OR ≥3 registries taken
 *   medium  — 1–2 registries taken
 *   low     — some registries known-free (or collision "unlikely") and 0 taken
 *   unknown — no usable signal (all probes failed / name not researched)
 */
export function deriveCrowding(
  namespaces: Partial<Record<string, Avail>>,
  collision: "likely" | "unlikely" | "unknown",
): Crowding {
  const entries = Object.entries(namespaces) as [string, Avail][];
  const known = entries.filter(([, v]) => v === "taken" || v === "available").length;
  const taken = entries.filter(([, v]) => v === "taken");

  // A single exact-name hit in a high-signal product/package namespace is often
  // more meaningful than a generic weak overlap. Weight the default Tier-A
  // namespaces so the badge better reflects professional collision judgment
  // while still staying deterministic and free.
  const weights: Record<string, number> = {
    github: 2,
    npm: 2,
    pypi: 2,
    docker: 2,
    huggingface: 2,
    crates: 1.5,
    jsr: 1.5,
  };
  const overlap = taken.reduce((sum, [source]) => sum + (weights[source] ?? 1), 0);

  if (collision === "likely" && overlap >= 2) return "high";
  if (overlap >= 4) return "high";
  if (collision === "likely") return "medium";
  if (overlap >= 2) return "medium";
  if (overlap > 0) return "medium";
  if (known >= 2 || collision === "unlikely") return "low";
  if (known > 0) return "low";
  return "unknown";
}

/**
 * Per-TLD score (0–100) — pure, ranks endings WITHIN a name row.
 * Base by desirability tier (.com is the universal outlier), plus a fit bonus
 * when the ending's semantics match the user's idea text (e.g. an AI product
 * lifts .ai above other tier-1 endings).
 */
export interface TldScore {
  score: number;
  /** True when the ending semantically matches the idea (drives the bonus). */
  ideaFit: boolean;
  /** User-facing copy: what this ending signals. Undefined for unknown TLDs. */
  meaning?: string;
}

function keywordMatchesIdea(haystack: string, keyword: string): boolean {
  // Short signals such as "ai", "ml", "api", and "cli" must be complete
  // tokens. A raw substring check would incorrectly classify words such as
  // "email", "retail", or "domain" as AI-related.
  if (keyword.length <= 3) {
    const escaped = keyword.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`(?:^|[^a-z0-9])${escaped}(?:$|[^a-z0-9])`, "i").test(
      haystack,
    );
  }
  return haystack.includes(keyword);
}

export function scoreTld(tld: string, idea: string): TldScore {
  const t = tld.toLowerCase();
  const semantics = TLD_SEMANTICS[t];
  const tier = tldTierOf(t);
  const base = t === "com" ? 95 : tier === 1 ? 80 : tier === 2 ? 65 : 50;

  const haystack = idea.toLowerCase();
  const ideaFit = Boolean(
    semantics?.keywords?.some((keyword) => keywordMatchesIdea(haystack, keyword)),
  );
  const score = Math.min(100, base + (ideaFit ? 20 : 0));

  const out: TldScore = { score, ideaFit };
  if (semantics?.meaning) out.meaning = semantics.meaning;
  return out;
}

/**
 * Ranking-only penalty (§8b amendment Jul 18): crowded names sort below
 * uncrowded peers, but the base score they display is untouched. "unknown"
 * is not penalized — absence of signal must never demote a name.
 */
export function crowdingPenalty(crowding: Crowding): number {
  if (crowding === "high") return 15;
  if (crowding === "medium") return 6;
  return 0;
}
