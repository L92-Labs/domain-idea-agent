/**
 * T6 — deterministic trademark-proximity scoring against a curated corpus of
 * well-known marks.
 *
 * Why not embeddings: the §14 minimal-deps + no-paid-services guardrails, the
 * need for per-candidate latency under ~0ms (this runs for every generated
 * name on EVERY suggest call), and the requirement that verdicts stay fully
 * deterministic and auditably explainable. Classic string metrics against a
 * bounded corpus deliver 90% of the "this name is dangerously close to a
 * famous brand" signal at zero cost.
 *
 * Non-legal by design (same posture as the §8 word list): proximity is an
 * ADVISORY signal that never touches the base score and never blocks a
 * candidate — it only informs the verdict badge and reasons.
 */

/** Curated corpus of well-known marks (lowercase). Deliberately broad across
 * consumer tech + a few classic non-tech marks people squish product names
 * into. NOT exhaustive; not legal advice. */
export const BRAND_CORPUS: readonly string[] = [
  // Tech / internet
  "google", "googol", "apple", "amazon", "microsoft", "meta", "facebook",
  "instagram", "whatsapp", "netflix", "nvidia", "openai", "chatgpt", "anthropic",
  "claude", "gemini", "copilot", "paypal", "pinterest", "shopify", "slack",
  "snapchat", "spotify", "stripe", "tesla", "tiktok", "twitch", "twitter",
  "uber", "vercel", "netlify", "cloudflare", "aws", "azure", "databricks",
  "notion", "figma", "canva", "linear", "airtable", "zoom", "dropbox",
  "atlassian", "gitlab", "github", "docker", "kubernetes", "mongodb", "redis",
  "supabase", "prisma", "postgres", "oracle", "salesforce", "adobe", "autodesk",
  "sony", "samsung", "xiaomi", "huawei", "oppo", "nokia", "motorola", "oneplus",
  "asus", "acer", "lenovo", "intel", "qualcomm", "cisco",
  // Consumer + delivery + mobility + commerce
  "airbnb", "lyft", "doordash", "grubhub", "instacart", "booking", "expedia",
  "tripadvisor", "skyscanner", "wework", "peloton", "strava", "nike", "adidas",
  "puma", "zara", "uniqlo", "shein", "temu", "ikea", "wayfair", "etsy", "ebay",
  "wish", "aliexpress", "alibaba",
  // Media / entertainment / social
  "soundcloud", "deezer", "youtube", "vimeo", "disney", "pixar", "hulu",
  "roku", "kindle", "audible", "medium", "substack", "quora", "reddit",
  "discord", "telegram", "signal", "bluesky", "mastodon", "threads", "tumblr",
  "flickr", "imgur",
  // Productivity / dev tools / fintech people name products after
  "asana", "trello", "jira", "confluence", "basecamp", "clickup", "hubspot",
  "mailchimp", "intercom", "zendesk", "twilio", "plaid", "brex", "ramp",
  "wise", "revolut", "chime", "sofi", "klarna", "afterpay", "affirm",
  "square", "clover", "toast", "otter", "fireflies",
];

/** Unique, lowercase, length ≥ 1. */
export const BRAND_CORPUS_SET: ReadonlySet<string> = new Set(BRAND_CORPUS);

/** Bounded Levenshtein: bails out once the distance provably exceeds `max`. */
export function boundedLevenshtein(a: string, b: string, max: number): number {
  if (a === b) return 0;
  if (Math.abs(a.length - b.length) > max) return max + 1;
  const prev = new Array<number>(b.length + 1);
  const curr = new Array<number>(b.length + 1);
  for (let j = 0; j <= b.length; j++) prev[j] = j;
  for (let i = 1; i <= a.length; i++) {
    curr[0] = i;
    let rowMin = curr[0]!;
    for (let j = 1; j <= b.length; j++) {
      const cost = a.charCodeAt(i - 1) === b.charCodeAt(j - 1) ? 0 : 1;
      curr[j] = Math.min(
        (prev[j] ?? 0) + 1,
        (curr[j - 1] ?? 0) + 1,
        (prev[j - 1] ?? 0) + cost,
      );
      rowMin = Math.min(rowMin, curr[j]!);
    }
    if (rowMin > max) return max + 1; // early bail
    for (let j = 0; j <= b.length; j++) prev[j] = curr[j]!;
  }
  return prev[b.length] ?? max + 1;
}

/** Jaro similarity (no winkler boost needed at these lengths; keeps it simple). */
export function jaro(a: string, b: string): number {
  if (a === b) return 1;
  if (a.length === 0 || b.length === 0) return 0;
  const window = Math.max(0, Math.floor(Math.max(a.length, b.length) / 2) - 1);
  const aFlags = new Array<boolean>(a.length).fill(false);
  const bFlags = new Array<boolean>(b.length).fill(false);
  let matches = 0;
  for (let i = 0; i < a.length; i++) {
    const start = Math.max(0, i - window);
    const end = Math.min(i + window + 1, b.length);
    for (let j = start; j < end; j++) {
      if (!bFlags[j] && a[i] === b[j]) {
        aFlags[i] = true;
        bFlags[j] = true;
        matches += 1;
        break;
      }
    }
  }
  if (matches === 0) return 0;
  let transpositions = 0;
  let k = 0;
  for (let i = 0; i < a.length; i++) {
    if (!aFlags[i]) continue;
    while (!bFlags[k]) k += 1;
    if (a[i] !== b[k]) transpositions += 1;
    k += 1;
  }
  transpositions /= 2;
  return (matches / a.length + matches / b.length + (matches - transpositions) / matches) / 3;
}

export interface TmProximity {
  level: "none" | "low" | "high";
  /** The corpus entry that triggered the signal (absent when "none"). */
  match?: string;
}

const CONTAINMENT_MIN = 5;

/**
 * Compute trademark proximity for one candidate name (pure, synchronous).
 *
 *   high — the name IS a corpus mark, contains one (≥5 chars, "notionly" ⊃
 *          "notion"), is contained by one ("note" ⊂ "notion" is NOT flagged
 *          — too short to be meaningful), or is 1 edit away (≥4 chars).
 *   low  — 2 edits away (≥5 chars) or Jaro ≥ 0.88 ("strpe", "fazebook").
 *   none — everything else.
 */
export function deriveTmProximity(name: string): TmProximity {
  const n = name.toLowerCase();
  if (!n || n.length < 3) return { level: "none" };

  for (const brand of BRAND_CORPUS_SET) {
    // Exact match — level high, no ambiguity.
    if (n === brand) return { level: "high", match: brand };
    // Affix containment, meaningful length only: "notionly" ⊃ "notion" or
    // "mediu" ⊂ "medium" flag; an infix hit like "cramps" ⊃ "ramp" does NOT
    // (startsWith/endsWith only, both sides ≥5 chars).
    if (n.length >= CONTAINMENT_MIN && brand.length >= CONTAINMENT_MIN) {
      if (n.startsWith(brand) || n.endsWith(brand) || brand.startsWith(n) || brand.endsWith(n)) {
        return { level: "high", match: brand };
      }
    }
  }

  // Fuzzy passes: distance-1 first (high), then distance-2 / Jaro (low).
  for (const brand of BRAND_CORPUS_SET) {
    if (Math.abs(n.length - brand.length) > 2) continue;
    if (n.length >= 4 && boundedLevenshtein(n, brand, 1) <= 1) {
      return { level: "high", match: brand };
    }
  }
  let best: TmProximity = { level: "none" };
  for (const brand of BRAND_CORPUS_SET) {
    if (Math.abs(n.length - brand.length) > 2) continue;
    if (n.length >= 5 && boundedLevenshtein(n, brand, 2) <= 2) {
      return { level: "low", match: brand };
    }
    if (jaro(n, brand) >= 0.88) {
      if (best.level === "none") best = { level: "low", match: brand };
    }
  }
  return best;
}
