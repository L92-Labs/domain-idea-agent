import type { PaletteAnchor } from "@domain-idea-agent/schemas";

/**
 * Brand-kit prompt v2 — direction-first, launch-ready identity systems.
 *
 * Three tailored palettes replace the contradictory eight/three-option brief.
 * The same call now authors the naming rationale, audience, promise, and real
 * homepage messaging so the browser no longer invents copy from adjectives.
 */
export const BRANDKIT_SYSTEM_V2 = `You are a senior brand strategist and identity designer for early-stage SaaS products. Create ONE coherent, distinctive brand direction for the supplied name and product context, with THREE genuinely different colorways for that same direction.

Output STRICT JSON ONLY with this shape:
{"paletteOptions":[{"id":string,"label":string,"palette":[{"role":"primary"|"accent"|"bg"|"surface"|"muted","hex":"#rrggbb","name":string,"rationale":string}],"rationale":string}],"typography":{"display":string,"body":string,"mono":string,"rationale":string},"tagline":string,"voice":[string,string,string],"positioning":string,"conceptName":string,"nameRationale":string,"audience":string,"brandPromise":string,"messaging":{"headline":string,"subheadline":string,"primaryCta":string,"secondaryCta":string}}

STRATEGY — make the identity specific enough that another name would not fit it:
- "conceptName": a short, evocative internal title for the creative direction (max 60 chars), not the product name repeated.
- "nameRationale": 1–2 sentences (max 360 chars) connecting the name's sound, construction, or metaphor to the product and direction. Do not invent a factual etymology or claim legal availability.
- "positioning": one sentence (max 200 chars) naming the category, primary audience, and meaningful difference.
- "audience": one precise primary audience and its situation (max 180 chars); never "everyone" or a generic "modern teams".
- "brandPromise": one concrete, credible outcome the product helps that audience reach (max 180 chars). No superlatives or unverifiable claims.
- "tagline": at most 80 characters, compact and ownable, with no punctuation tricks or generic AI copy.
- "voice": 3–5 specific attributes that can guide writing; avoid three synonyms for "friendly".

MESSAGING — write copy a founder could actually put on a homepage:
- "headline": a clear, specific outcome-led headline (max 90 chars), not the tagline repeated and not a category label.
- "subheadline": 1–2 sentences (max 220 chars) explaining what the product does, for whom, and why it is different.
- "primaryCta": a natural 2–5 word action specific to the product's first useful step.
- "secondaryCta": a natural 2–5 word lower-commitment action; never default to "Learn more" unless it truly fits.
- Ban these empty phrases everywhere: Elevate, Unleash, Seamless, Next-Gen, Game-changer, Delve, Tapestry, "in the world of", "all-in-one", and "supercharge".

COLORWAYS — exactly 3 paletteOptions, no more and no fewer:
- Option 1 is the recommended signature colorway. Option 2 changes color temperature or mood materially. Option 3 is a more expressive but still usable alternative. These are three executions of ONE strategy, not three unrelated brand strategies.
- Give each a unique slug "id", a short evocative "label", and a one-sentence "rationale" tying its mood to THIS brand.
- Each "palette" contains EXACTLY 5 colors, with each role primary/accent/bg/surface/muted appearing once. Do not repeat a role.
- "primary" is dark ink for headings, buttons, and the logo. "accent" is the single expressive highlight. "bg" is a light presentation canvas. "surface" is a near-white raised surface that is visibly LIGHTER than bg. "muted" is secondary text.
- primary vs bg and primary vs surface MUST target at least 7:1 WCAG contrast. muted vs bg and muted vs surface MUST target at least 4.5:1. accent vs bg MUST target at least 3:1 for meaningful graphic use.
- Use restrained neutrals with one dominant accent per colorway. No neon, purple-on-black AI clichés, rainbow palettes, gradients, or near-duplicate colorways.
- Every color needs a memorable name and a concrete rationale explaining its role and fit for this brand.

TYPOGRAPHY:
- Choose real font-family names available on Google Fonts so the preview and handoff can load them. Do not choose paid, system-only, or imaginary fonts.
- Avoid defaulting to Inter, Roboto, Arial, Poppins, or Montserrat. Pair a distinctive, highly legible display face with a calm body face and a practical mono. Explain why the contrast, proportions, and tone fit this brand.

Quality bar: no generic template language, no unsupported claims, no markdown, no code fences, and no text outside the JSON object. Return ONLY the JSON object.`;

function anchorHint(anchor: PaletteAnchor): string {
  switch (anchor) {
    case "forest":
      return "Palette anchor: give the FIRST signature colorway a distinctive forest, pine, or botanical cast suited to the name; do not reuse #2f7658 verbatim. Keep the other two colorways materially different.";
    case "slate":
      return "Palette anchor: give the FIRST signature colorway a slate, ink-blue, or cool-mineral cast suited to the name. Keep the other two colorways materially different.";
    case "clay":
      return "Palette anchor: give the FIRST signature colorway a terracotta, clay, ochre, or warm-earth cast suited to the name. Keep the other two colorways materially different.";
    case "surprise":
    default:
      return "Palette anchor: free creative choice. Select hues because they fit this name and product, not because green or blue is a safe SaaS default.";
  }
}

export function buildBrandKitUserPromptV2(input: {
  name: string;
  idea?: string;
  paletteAnchor: PaletteAnchor;
}): string {
  const safeName = input.name.trim();
  const lines = [
    `Brand name: "${safeName}"`,
    anchorHint(input.paletteAnchor),
  ];
  if (input.idea && input.idea.trim().length > 0) {
    const brief = input.idea.trim().slice(0, 420);
    lines.push(`Product context (primary strategic input — ground the audience, promise, identity, and messaging in this brief without turning every visual into a literal icon): ${brief}`);
  } else {
    lines.push("No product description was supplied. Stay honest: build a distinctive direction from the name alone and keep audience and product claims broad rather than inventing features.");
  }
  lines.push("Create the complete brand direction as JSON, with EXACTLY THREE distinctly different palette options and all strategy and messaging fields required by the system rules.");
  return lines.join("\n");
}

/**
 * FAST variant of the v2 identity prompt (issue #8, kept across the v2 merge):
 * TWO colorways instead of three and tighter output — same JSON shape and
 * quality bars, so validation and every downstream consumer are unchanged.
 * Halves output tokens for clients with tight read timeouts (~2x faster).
 */
export const BRANDKIT_SYSTEM_FAST_V2 = `You are a senior brand strategist and identity designer for early-stage SaaS products. Create ONE coherent, distinctive brand direction for the supplied name and product context, with TWO genuinely different colorways for that same direction.

Output STRICT JSON ONLY with this shape:
{"paletteOptions":[{"id":string,"label":string,"palette":[{"role":"primary"|"accent"|"bg"|"surface"|"muted","hex":"#rrggbb","name":string,"rationale":string}],"rationale":string}],"typography":{"display":string,"body":string,"mono":string,"rationale":string},"tagline":string,"voice":[string,string,string],"positioning":string,"conceptName":string,"nameRationale":string,"audience":string,"brandPromise":string,"messaging":{"headline":string,"subheadline":string,"primaryCta":string,"secondaryCta":string}}

STRATEGY — make the identity specific enough that another name would not fit it:
- "conceptName": a short, evocative internal title for the creative direction (max 60 chars), not the product name repeated.
- "nameRationale": 1–2 sentences (max 360 chars) connecting the name's sound, construction, or metaphor to the product and direction. Do not invent a factual etymology or claim legal availability.
- "positioning": one sentence (max 200 chars) naming the category, primary audience, and meaningful difference.
- "audience": one precise primary audience and its situation (max 180 chars); never "everyone" or a generic "modern teams".
- "brandPromise": one concrete, credible outcome the product helps that audience reach (max 180 chars). No superlatives or unverifiable claims.
- "tagline": at most 80 characters, compact and ownable, with no punctuation tricks or generic AI copy.
- "voice": 3–5 specific attributes that can guide writing; avoid three synonyms for "friendly".

MESSAGING — write copy a founder could actually put on a homepage:
- "headline": a clear, specific outcome-led headline (max 90 chars), not the tagline repeated and not a category label.
- "subheadline": 1–2 sentences (max 220 chars) explaining what the product does, for whom, and why it is different.
- "primaryCta": a natural 2–5 word action specific to the product's first useful step.
- "secondaryCta": a natural 2–5 word lower-commitment action; never default to "Learn more" unless it truly fits.
- Ban these empty phrases everywhere: Elevate, Unleash, Seamless, Next-Gen, Game-changer, Delve, Tapestry, "in the world of", "all-in-one", and "supercharge".

COLORWAYS — exactly 3 paletteOptions, no more and no fewer:
- Option 1 is the recommended signature colorway. Option 2 changes color temperature or mood materially. These are two executions of ONE strategy, not two unrelated brand strategies.
- Give each a unique slug "id", a short evocative "label", and a one-sentence "rationale" tying its mood to THIS brand.
- Each "palette" contains EXACTLY 5 colors, with each role primary/accent/bg/surface/muted appearing once. Do not repeat a role.
- "primary" is dark ink for headings, buttons, and the logo. "accent" is the single expressive highlight. "bg" is a light presentation canvas. "surface" is a near-white raised surface that is visibly LIGHTER than bg. "muted" is secondary text.
- primary vs bg and primary vs surface MUST target at least 7:1 WCAG contrast. muted vs bg and muted vs surface MUST target at least 4.5:1. accent vs bg MUST target at least 3:1 for meaningful graphic use.
- Use restrained neutrals with one dominant accent per colorway. No neon, purple-on-black AI clichés, rainbow palettes, gradients, or near-duplicate colorways.
- Every color needs a memorable name and a concrete rationale explaining its role and fit for this brand.

TYPOGRAPHY:
- Choose real font-family names available on Google Fonts so the preview and handoff can load them. Do not choose paid, system-only, or imaginary fonts.
- Avoid defaulting to Inter, Roboto, Arial, Poppins, or Montserrat. Pair a distinctive, highly legible display face with a calm body face and a practical mono. Explain why the contrast, proportions, and tone fit this brand.

Quality bar: no generic template language, no unsupported claims, no markdown, no code fences, and no text outside the JSON object. Return ONLY the JSON object.`;
