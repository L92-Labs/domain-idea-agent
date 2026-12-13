import { deriveTmProximity, type TmProximity } from "./brands.ts";

/**
 * Candidate filters and deterministic brand-safety signals (M1.4 / PHASE 2).
 *
 * Three responsibilities, all pure/best-effort and intentionally narrow:
 *
 *   1. Hard filter (item 1): drop generated candidates whose name contains an
 *      explicit profanity/brand-toxic substring. The list is hand-curated,
 *      small, and intentionally NON-EXHAUSTIVE — it is a brand-safety floor,
 *      NOT legal advice (no trademark or regulated-term matching happens here;
 *      those have their own scope). Each dropped name increments a date-sharded
 *      counter `metrics:filtered:{YYYY-MM-DD}` in the existing CACHE KV
 *      namespace (best-effort read-modify-write; no new infra).
 *
 *   2. Trademark heuristic wordlist (item 2): a SMALL, clearly-non-legal
 *      exact-match list of well-known marks, exposed as a Set for `tmScore`.
 *      This is the existing 10% slice of the base score (§8). It is heuristic
 *      and documented non-legal; it COMPLEMENTS (does not replace) `tmScore`,
 *      which the route now also receives via `tmList`. Operators of commercial
 *      services MUST do their own trademark clearance.
 *
 *   3. Advisory signals (item 3): deterministic NATO-phonetic / radio-test
 *      ambiguity and typo/near-duplicate signals, surfaced as a non-score
 *      `signals` field on the result row. They NEVER feed the base score
 *      (§8b amendment: the displayed base score stays 35/25/20/10/10; signals
 *      are advisory only).
 *
 * §14 guardrails: no network, no scraping, no paid services, no new deps. All
 * functions here are pure except `bumpFilteredCounter`, which is best-effort
 * KV only and swallows every error so a metrics write can never fail a request.
 */

// ---- Unfortunate-substring hard filter (item 1) ----

/**
 * Hand-curated, clearly NON-LEGAL brand-safety substring list. Substring check:
 * `name.toLowerCase().includes(substring)`.
 *
 * Intentionally NON-EXHAUSTIVE — defense in depth behind the LLM's own refusal.
 * Each entry is chosen to minimize false positives in real brandable names:
 * ambiguous short tokens ("ass", "hell", "crap", "cock", "damn") are
 * intentionally OMITTED because they would also match "class" / "shell" /
 * "scrap" / "cockpit" / "abandon". This is NOT a trademark list and NOT a
 * regulated-term list.
 *
 * The list lives inline (not a JSON data file) so the "non-legal, non-
 * exhaustive" disclaimer stays co-located with the entries and no new build
 * config is needed.
 */
const TOXIC_SUBSTRINGS = [
  "arsehole",
  "asshole",
  "bastard",
  "bitch",
  "clitor",
  "cunt",
  "dick",
  "dildo",
  "faggot",
  "fellatio",
  "fuck",
  "kike",
  "motherfuck",
  "nigga",
  "nigger",
  "penis",
  "piss",
  "porn",
  "prick",
  "pussy",
  "retard",
  "shit",
  "skank",
  "slut",
  "spic",
  "twat",
  "vagina",
  "wank",
  "whore",
] as const;

/** Lowercased readonly view used by the matcher. */
export const TOXIC_SUBSTRINGS_LIST: readonly string[] = TOXIC_SUBSTRINGS;

/** True when `name` contains any curated unfortunate substring. Case-insensitive. */
export function containsToxicSubstring(name: string): boolean {
  const lower = name.toLowerCase();
  return TOXIC_SUBSTRINGS.some((s) => lower.includes(s));
}

// ---- Trademark heuristic wordlist (item 2) ----

/**
 * Small, hand-curated, clearly NON-LEGAL heuristic list of well-known marks.
 * Exact-match only (the bare name equals one of these). Used by `tmScore` as
 * the existing 10% slice of the base score. NOT a trademark clearance —
 * operators of commercial services MUST do their own clearance; this list only
 * catches the most obvious collisions (e.g. a candidate literally named
 * "google" or "stripe"). Scope is the §8 heuristic only — no regulated-term
 * matching, no fuzzy match.
 */
const TRADEMARK_WORDS = [
  "airbnb",
  "amazon",
  "anthropic",
  "apple",
  "cloudflare",
  "discord",
  "dropbox",
  "facebook",
  "figma",
  "github",
  "gitlab",
  "google",
  "instagram",
  "intel",
  "linear",
  "linkedin",
  "lyft",
  "microsoft",
  "netflix",
  "nvidia",
  "openai",
  "paypal",
  "pinterest",
  "shopify",
  "slack",
  "snapchat",
  "spotify",
  "stripe",
  "tesla",
  "tiktok",
  "twitch",
  "twitter",
  "uber",
  "vercel",
  "whatsapp",
  "youtube",
  "zoom",
] as const;

/** Lowercased readonly view (introspection / tests). */
export const TRADEMARK_WORDS_LIST: readonly string[] = TRADEMARK_WORDS;

/**
 * Pre-built Set for `scoreName({ tmList })`. Cheap to share — it is never
 * mutated. Constructed once at module init.
 */
export const TM_SET: Set<string> = new Set(TRADEMARK_WORDS);

// ---- KV daily counter (item 1) ----

/** Date-sharded key: `metrics:filtered:YYYY-MM-DD`. */
export const FILTERED_KEY = (dateString: string) => `metrics:filtered:${dateString}`;
/** ~3 months retention. Counters are observability-only; older shards roll off. */
export const FILTERED_TTL_SECONDS = 90 * 24 * 60 * 60;

/**
 * Add `delta` (the count of names dropped by the hard filter on this request)
 * to the date-sharded counter. Best-effort read-modify-write — KV is
 * eventually consistent so two concurrent increments can race and lose one
 * update; that is acceptable for an observability counter (we never block on
 * it and never read it for correctness). Any KV error is swallowed so the
 * request can never fail on the counter's behalf.
 */
export async function bumpFilteredCounter(
  kv: KVNamespace,
  delta: number,
  now: Date = new Date(),
): Promise<void> {
  if (delta <= 0) return;
  const key = FILTERED_KEY(now.toISOString().slice(0, 10));
  try {
    const prev = await kv.get(key);
    const parsed = prev ? parseInt(prev, 10) : 0;
    const next = (Number.isFinite(parsed) ? parsed : 0) + delta;
    await kv.put(key, String(next), { expirationTtl: FILTERED_TTL_SECONDS });
  } catch {
    // Observability only; never fail the request on the counter's behalf.
  }
}

// ---- Advisory signals (item 3) ----

export type SignalLevel = "none" | "low" | "high";

/**
 * NATO-phonetic / radio-test ambiguity. Estimates how confusing the name is
 * to spell out loud (e.g. over the phone or in a podcast ad read).
 *
 * Heuristics, all deterministic and easy to audit:
 *   - Adjacent letter pairs that sound similar when spoken separately
 *     (m/n, b/d, b/p, d/t, p/t, f/s, f/v, v/w, q/k, c/k, c/s, g/j) — each +1.
 *   - Letter sequences that change sound based on the following letter
 *     ("c" before e/i/y is "s" vs "k"; "g" before e/i/y is "j" vs "g") — each +1.
 *   - A run of 3+ identical letters ("aaaa") — unlikely in a real brandable
 *     name and confusing verbally — adds 3 (degenerate enough to flag high).
 *
 * Thresholds: 0 => "none", 1–2 => "low", 3+ => "high".
 *
 * This is a SOFT signal — it does NOT affect the base score (§8b).
 */
const CONFUSABLE_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ["m", "n"],
  ["b", "d"],
  ["b", "p"],
  ["d", "t"],
  ["p", "t"],
  ["f", "s"],
  ["f", "v"],
  ["v", "w"],
  ["q", "k"],
  ["c", "k"],
  ["c", "s"],
  ["g", "j"],
];

const SOFT_HARD_LETTERS = new Set(["c", "g"]);
const SOFT_HARD_FOLLOWERS = new Set(["e", "i", "y"]);

export function radioAmbiguity(name: string): SignalLevel {
  const lower = name.toLowerCase();
  if (!lower) return "none";
  let s = 0;

  // Adjacent confusable pairs.
  for (let i = 0; i < lower.length - 1; i++) {
    const a = lower[i]!;
    const b = lower[i + 1]!;
    if (CONFUSABLE_PAIRS.some(([x, y]) => (a === x && b === y) || (a === y && b === x))) {
      s += 1;
    }
  }

  // Soft/hard ambiguity: c or g before e/i/y.
  for (let i = 0; i < lower.length - 1; i++) {
    if (SOFT_HARD_LETTERS.has(lower[i]!) && SOFT_HARD_FOLLOWERS.has(lower[i + 1]!)) {
      s += 1;
    }
  }

  // Run of 3+ identical letters (also confusing verbally).
  if (/(.)\1\1/.test(lower)) s += 3;

  if (s >= 3) return "high";
  if (s >= 1) return "low";
  return "none";
}

/**
 * Surfaces likely typo / stutter patterns in a generated name. Deterministic.
 *
 * Heuristics:
 *   - A run of 3+ identical letters ("bookkk") — almost certainly a typo or a
 *     key-repeat stutter. Adds 2.
 *   - Two adjacent doubled pairs ("aabb", "xxyy") — rare in real <=15-char
 *     brandables and looks like a stutter. Adds 1.
 *
 * Doubled pairs by themselves are NOT flagged: real brandables use them all
 * the time ("google", "book", "spoon", "deep", "letter"). Triple+ is the tell.
 *
 * Thresholds: 0 => "none", 1 => "low", 2+ => "high".
 */
export function typoRisk(name: string): SignalLevel {
  const lower = name.toLowerCase();
  if (!lower) return "none";
  let s = 0;

  // Triple+ identical letters — strong typo signal.
  if (/(.)\1\1/.test(lower)) s += 2;

  // Two adjacent doubled pairs (stutter pattern).
  if (/(.)\1(.)\2/.test(lower)) s += 1;

  if (s >= 2) return "high";
  if (s >= 1) return "low";
  return "none";
}

/** Combined deterministic signals surfaced on the result row (item 3). */
export interface NameSignals {
  radioAmbiguity: SignalLevel;
  typoRisk: SignalLevel;
  /** T6 — well-known-brand proximity (advisory, never feeds the base score). */
  tmProximity?: TmProximity;
}

/** Pure: compute both advisory signals for one name. */
export function deriveSignals(name: string): NameSignals {
  const proximity = deriveTmProximity(name);
  return {
    radioAmbiguity: radioAmbiguity(name),
    typoRisk: typoRisk(name),
    ...(proximity.level !== "none" ? { tmProximity: proximity } : {}),
  };
}
