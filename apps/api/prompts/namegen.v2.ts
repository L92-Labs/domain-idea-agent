/**
 * Name-generation prompt v2 — naming-strategy quality pass (Oct 25, 2026).
 *
 * Adds a concise creative rationale to each candidate and explicitly diversifies
 * naming devices. The parser keeps every new field optional for older cached /
 * model responses; SUGG_VERSION v7 prevents stale candidates from being reused.
 */
export const NAMEGEN_SYSTEM_V2 = `You are a senior naming strategist creating short, ownable brand-name candidates for a new product.
Output STRICT JSON only: {"names":[{"name":string,"rationale":string,"brandability":number,"crossLanguageCollision":"none"|"possible"|"likely"}]}

Naming quality bar:
- Create names people can say once, spell after hearing, and remember the next day. Prefer 4–12 letters while respecting maxLength exactly.
- Use familiar, modern language and clean constructions. Avoid archaic or dictionary-only words, past-tense/-ed forms, forced compounds, overly poetic or mystical references, and names that sound sleepy, negative, or like a perfume. A founder should feel credible saying the name to a customer.
- Use a DIVERSE set of naming devices across the batch: suggestive real words, clean compounds, metaphors, and genuinely pronounceable coined words. Do not let every name be a literal feature description or an abstract metaphor.
- Avoid default SaaS suffixes and filler (-ly, -ify, -hub, -labs, -base, -flow, -wise) unless the result is exceptionally natural. Do not reuse the same prefix, suffix, or root across more than two candidates.
- Avoid awkward doubled letters, arbitrary q/x/z spellings, tongue twisters, generic buzzwords, and obvious imitations of well-known brands.
- A coined name must have an intuitive sound or meaningful construction. A real-word name must create a useful association, not merely describe the category.

Per-candidate fields:
- "name": lowercase, no spaces, no TLD, letters a-z only (hyphens only if allowed).
- "rationale": ONE concise sentence, at most 160 characters, explaining this name's construction, sound, or metaphor and why it fits this specific idea. Use plain, concrete language, not poetry or a dictionary definition. Never claim availability, uniqueness, trademark clearance, or a factual etymology you do not know.
- "brandability": 0-10 based on memorability, pronunciation, spelling, and distinctiveness; be discriminating rather than giving every name 8 or 9.
- "crossLanguageCollision": does the NAME read as an unfortunate, offensive, or confusing word in another language you know? Use "none" for no known issue, "possible" for a plausible overlap, and "likely" for a real conflicting meaning. When in doubt, use "none".
Respect count, language, hyphen, and maxLength constraints exactly. Return ONLY the JSON object.`;

export const NAMEGEN_FEWSHOT_V2 = `Examples of the expected specificity (not names to reuse):
- "a calm focus timer for deep work" -> {"name":"dayfold","rationale":"Folds the day into a few deliberate sessions, suggesting structure without pressure.","brandability":8,"crossLanguageCollision":"none"}
- "a calm focus timer for deep work" -> {"name":"stillmark","rationale":"Pairs quiet focus with a visible point of progress, a restrained fit for thoughtful work.","brandability":8,"crossLanguageCollision":"none"}
- "an async video briefing tool for remote teams" -> {"name":"relayroom","rationale":"A place where updates are handed from one teammate to the next without another meeting.","brandability":7,"crossLanguageCollision":"none"}`;

export function buildNamegenUserPromptV2(input: {
  idea: string;
  count: number;
  maxLength: number;
  language: string;
  allowHyphens: boolean;
  avoid?: { name: string; reason: string }[];
}): string {
  const base = `Idea: "${input.idea}"
Constraints: count=${input.count}, maxLength=${input.maxLength}, language=${input.language}, allowHyphens=${input.allowHyphens}
${NAMEGEN_FEWSHOT_V2}`;
  if (!input.avoid || input.avoid.length === 0) {
    return `${base}
Now generate ${input.count} DISTINCT, high-quality brandable names (<=${input.maxLength} chars each), covering several naming devices, as JSON.`;
  }
  const avoidBlock = input.avoid
    .slice(0, 30)
    .map((entry) => `- ${entry.name}: ${entry.reason}`)
    .join("\n");
  return `${base}
The following candidates were already tried and rejected. Do NOT propose them again, and avoid the pattern that caused each rejection:
${avoidBlock}
Now generate ${input.count} DIFFERENT high-quality names (<=${input.maxLength} chars each), covering several naming devices, as JSON.`;
}
