/**
 * Versioned name-generation prompts (M1.2). Source of truth for the SYSTEM,
 * few-shot, and user-prompt templates used by `core/namegen.ts`. Prompts are
 * TS string constants so no new build config is needed for the Worker.
 *
 * Bump the version suffix (`namegen.v2.ts`) when the prompt text changes
 * materially. `core/cache.ts::SUGG_VERSION` covers response-shape changes; a
 * prompt-text edit that alters the candidate distribution should land as a new
 * versioned file and be referenced from `namegen.ts`, so older deployments
 * keep their cache semantics until the version flips.
 *
 * v1 — extracted verbatim from the original inline strings (Jul 18 baseline).
 */

// The JSON contract was extended (M1.4 item 4) to also ask for
// `crossLanguageCollision` on each candidate — reusing this single Kimi call,
// with NO additional model call. The parser accepts older responses that omit
// the field (treats absence as undefined, which the route surfaces as "none")
// so the change stays backward-compatible; the cache version is the
// cache-bust signal for the parsed shape.
export const NAMEGEN_SYSTEM_V1 = `You generate short, brandable domain-name candidates for a business idea.
Hard rules:
- Output STRICT JSON only: {"names":[{"name":string,"brandability":number,"crossLanguageCollision":"none"|"possible"|"likely"}]}
- "name": lowercase, no spaces, no TLD, letters a-z only (hyphens only if allowed).
- "brandability": 0-10 (pronounceable, memorable, easy to spell, no awkward doubled letters).
- "crossLanguageCollision": does the NAME (not the idea) read as an unfortunate, offensive, or confusing word in another language you know? Use "none" if no known issue, "possible" if there is a plausible overlap, "likely" if it is a real word with a different/offensive meaning. When in doubt, prefer "none".
- Respect count and maxLength exactly.
Return ONLY the JSON object.`;

export const NAMEGEN_FEWSHOT_V1 = `Examples (idea -> names):
- "AI note app for doctors" -> neatcare, chartly, medinote, notemd, rounds
- "fast grocery delivery" -> swiftcart, cartzip, groceree, dashly, vittle
- "minimal habit tracker" -> streaq, habitly, minmo, dailydo, nudge`;

/**
 * Build the user prompt for one name-generation call. Pure function — no I/O,
 * no logging — so it is trivially unit-testable and snapshot-able.
 *
 * M2.2 — accepts an optional `avoid` list (names already rejected by the
 * professional loop, with one-line reasons). Round 2 of the loop feeds back the
 * round-1 rejections so the model does not regenerate the same failed names.
 * The avoid list is rendered as a literal "do not propose" block; reasons are
 * included so the model can avoid the PATTERN (e.g. "suffixed with -ly") and
 * not just the literal string. The avoid block is intentionally bounded
 * (≤30 entries) and the prompt still demands the same JSON shape, so the
 * existing parser + cache key cover round-2 responses unchanged.
 */
export function buildNamegenUserPromptV1(input: {
  idea: string;
  count: number;
  maxLength: number;
  language: string;
  allowHyphens: boolean;
  direction?: string | undefined;
  avoid?: { name: string; reason: string }[];
}): string {
  const base = `Idea: "${input.idea}"
Constraints: count=${input.count}, maxLength=${input.maxLength}, language=${input.language}, allowHyphens=${input.allowHyphens}
${input.direction ? `Creative direction (advisory hint from the caller — weave it in as theme/tone; the facts of the Idea above still dominate, and do NOT introduce product categories the Idea does not mention): "${input.direction}"` : ""}
${NAMEGEN_FEWSHOT_V1}`;
  if (!input.avoid || input.avoid.length === 0) {
    return `${base}
Now generate ${input.count} brandable names (<=${input.maxLength} chars each) as JSON.`;
  }
  // Render the avoid list as a compact bulleted block. Each entry is one line;
  // the model is told to skip both the literal AND the pattern that produced
  // the rejection. Cap at 30 entries to match the ADR-9 cap on screened
  // candidates (one rejection record per screened candidate).
  const avoidBlock = input.avoid
    .slice(0, 30)
    .map((entry) => `- ${entry.name}: ${entry.reason}`)
    .join("\n");
  return `${base}
The following candidates were already tried and rejected. Do NOT propose them again, and avoid the pattern that caused each rejection:
${avoidBlock}
Now generate ${input.count} DIFFERENT brandable names (<=${input.maxLength} chars each) as JSON.`;
}
