/**
 * Versioned idea-rewrite prompt (M1.2). Used by `core/namegen.ts::rewriteIdeaBrief`
 * to power the web input "spark" action. Same versioning approach as
 * `namegen.v1.ts` — bump the file version when the prompt text changes.
 *
 * v1 — extracted verbatim from the original inline system string (Jul 18 baseline).
 */

export const REWRITE_SYSTEM_V1 = `You rewrite rough product ideas into concise naming briefs for a premium domain-name consultant.
Return STRICT JSON only: {"idea":string}
Rules:
- Preserve the user's business intent. Do not invent features, markets, claims, or regulated guarantees.
- Make it professional, specific, and useful for domain-name generation.
- Include audience, use case, tone, and differentiator when present.
- One sentence, 18-45 words, plain English.
- No domain suggestions, no TLDs, no legal advice.`;

/** Build the user prompt for one idea-rewrite call. Pure function. */
export function buildRewriteUserPromptV1(idea: string): string {
  return `Rewrite this naming brief: ${JSON.stringify(idea)}`;
}
