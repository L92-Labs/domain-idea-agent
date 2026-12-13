import type { Page } from "@playwright/test";

const PALETTES = [
  {
    id: "quiet-forest",
    label: "Quiet forest",
    rationale: "Deep green and warm paper make sustained attention feel calm rather than clinical.",
    palette: [
      { role: "primary", hex: "#173f35", name: "Deep focus", rationale: "A grounded ink for clear heads and a legible mark." },
      { role: "accent", hex: "#a85d35", name: "Ember", rationale: "A restrained warm cue for session starts and progress." },
      { role: "bg", hex: "#f2f0e8", name: "Quiet paper", rationale: "A warm canvas that avoids the glare of a productivity dashboard." },
      { role: "surface", hex: "#fffdf8", name: "Open page", rationale: "A soft raised surface for cards and controls." },
      { role: "muted", hex: "#58665f", name: "Soft sage", rationale: "Secondary copy stays readable without competing with the task." },
    ],
  },
  {
    id: "ink-study",
    label: "Ink study",
    rationale: "Editorial navy and mineral neutrals give Lumen a more analytical, reflective character.",
    palette: [
      { role: "primary", hex: "#222b45", name: "Night study", rationale: "A composed navy for structure and concentration." },
      { role: "accent", hex: "#985b43", name: "Margin note", rationale: "A human, archival accent instead of a loud notification red." },
      { role: "bg", hex: "#f1f0ed", name: "Reading room", rationale: "A mineral ground for long-form reading." },
      { role: "surface", hex: "#ffffff", name: "Fresh sheet", rationale: "A crisp working surface for the timer and notes." },
      { role: "muted", hex: "#5e6270", name: "Pencil", rationale: "A measured secondary tone for supporting detail." },
    ],
  },
  {
    id: "warm-signal",
    label: "Warm signal",
    rationale: "Umber and terracotta make the ritual of starting a session feel tangible and human.",
    palette: [
      { role: "primary", hex: "#30231f", name: "Roasted umber", rationale: "A warm, near-black anchor with editorial weight." },
      { role: "accent", hex: "#a3462c", name: "Kiln", rationale: "A purposeful terracotta for meaningful action." },
      { role: "bg", hex: "#f7ede3", name: "Warm sand", rationale: "A gentle ground that makes focus feel inviting." },
      { role: "surface", hex: "#fffaf4", name: "Linen", rationale: "A warm, quiet surface for product UI." },
      { role: "muted", hex: "#6c5a52", name: "Taupe", rationale: "Warm secondary text with dependable contrast." },
    ],
  },
] as const;

const KIT = {
  palette: PALETTES[0].palette,
  typography: {
    display: "Fraunces",
    body: "Geist",
    mono: "JetBrains Mono",
    rationale: "Fraunces gives the brand a reflective editorial voice; Geist keeps every timer and setting direct.",
  },
  tagline: "Make room for deep work.",
  voice: ["calm", "encouraging", "deliberate"],
  positioning: "A calm focus timer for people who want fewer interruptions and more deliberate progress.",
  conceptName: "Quiet momentum",
  nameRationale: "Lumen suggests a small, steady light rather than a flood of stimulation. The direction treats focus as something protected: warm, visible, and easy to return to.",
  audience: "Independent knowledge workers and small creative teams who need sustained focus without a punitive productivity system.",
  brandPromise: "Protect one meaningful block of work at a time and finish with a clear sense of progress.",
  messaging: {
    headline: "Focus feels different when the noise stops.",
    subheadline: "Lumen gives thoughtful people a calm place to begin, one deliberate session at a time. No streak anxiety, no busy dashboard — just a clear next block of work.",
    primaryCta: "Start a focus session",
    secondaryCta: "See how it works",
  },
};

function brandMd(): string {
  return `# Lumen\n\n> ${KIT.tagline}\n\n**Concept:** ${KIT.conceptName}\n\n## Direction\n\n**Name rationale:** ${KIT.nameRationale}\n\n**Audience:** ${KIT.audience}\n\n**Brand promise:** ${KIT.brandPromise}\n\n## Positioning\n\n${KIT.positioning}\n\n## Homepage messaging\n\n**Headline:** ${KIT.messaging.headline}\n\n**Subheadline:** ${KIT.messaging.subheadline}\n\n- **Primary CTA:** ${KIT.messaging.primaryCta}\n- **Secondary CTA:** ${KIT.messaging.secondaryCta}\n\n## Voice\n\n- calm\n- encouraging\n- deliberate\n\n## Palette\n\n| Role | Hex | Name | Rationale |\n|---|---|---|---|\n| primary | \`#173f35\` | Deep focus | A grounded ink for clear heads and a legible mark. |\n| accent | \`#a85d35\` | Ember | A restrained warm cue for session starts and progress. |\n| bg | \`#f2f0e8\` | Quiet paper | A warm canvas that avoids the glare of a productivity dashboard. |\n| surface | \`#fffdf8\` | Open page | A soft raised surface for cards and controls. |\n| muted | \`#58665f\` | Soft sage | Secondary copy stays readable without competing with the task. |\n\n## Typography\n\n- **Display:** Fraunces\n- **Body:** Geist\n- **Mono:** JetBrains Mono\n- **Rationale:** ${KIT.typography.rationale}\n\n## Usage\n\n- **Minimum size:** mark 16 px (favicon floor).\n`;
}

function kitResponse(assets: Record<string, string> = {}) {
  return {
    name: "Lumen",
    kit: KIT,
    paletteOptions: PALETTES,
    tokensCss: ":root { --brand-primary: #173f35; --brand-accent: #a85d35; }",
    tokensJson: JSON.stringify({ color: { primary: { value: "#173f35" } }, messaging: KIT.messaging }),
    brandMd: brandMd(),
    assets,
    usage: { minSize: 16, clearSpace: 0.25, prohibited: ["Do not stretch the mark."] },
    cached: false,
  };
}

const MARKS = [
  {
    concept: "Monogram",
    svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><path d="M20 10v42h27" fill="none" stroke="#173f35" stroke-width="7" stroke-linecap="round" stroke-linejoin="round"/><circle cx="45" cy="19" r="6" fill="#a85d35"/></svg>',
  },
  {
    concept: "Abstract symbol",
    svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><circle cx="32" cy="32" r="19" fill="none" stroke="#173f35" stroke-width="7"/><path d="M16 36c9-2 17-10 22-22 5 13 9 23 12 34" fill="none" stroke="#173f35" stroke-width="6" stroke-linecap="round"/><circle cx="43" cy="19" r="5" fill="#a85d35"/></svg>',
  },
  {
    concept: "Geometric mark",
    svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect x="12" y="12" width="28" height="40" rx="8" fill="#173f35"/><path d="M29 12h23v23" fill="none" stroke="#173f35" stroke-width="7" stroke-linecap="round"/><circle cx="46" cy="18" r="6" fill="#a85d35"/></svg>',
  },
];

function logoCandidate(index: number) {
  const mark = MARKS[index] ?? MARKS[0]!;
  return {
    model: "recraft-test",
    svg: mark.svg,
    prompt: "Hermetic UI fixture",
    concept: mark.concept,
    latencyMs: 1000,
    costUsd: 0.08,
    checksum: `fixture-${index}`,
    cached: false,
  };
}

/** Fully hermetic Brand Studio API: no model calls or paid image generation. */
export async function installBrandMocks(page: Page, options: { logoForbidden?: boolean } = {}) {
  await page.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === "/api/brand-kit") {
      const body = route.request().postDataJSON() as { markSvg?: string };
      const assets: Record<string, string> = body.markSvg
        ? {
            mark: body.markSvg,
            recoloredMark: body.markSvg,
            mono: body.markSvg.replaceAll(/#[0-9a-fA-F]{6}/g, "currentColor"),
            inverse: body.markSvg.replaceAll(/#[0-9a-fA-F]{6}/g, "#ffffff"),
            favicon: body.markSvg,
          }
        : {};
      await route.fulfill({ contentType: "application/json", body: JSON.stringify(kitResponse(assets)) });
      return;
    }
    if (url.pathname === "/api/logo") {
      if (options.logoForbidden) {
        await route.fulfill({
          status: 403,
          contentType: "application/json",
          body: JSON.stringify({ error: { code: "FORBIDDEN", message: "Pro required for this fixture." } }),
        });
        return;
      }
      const body = route.request().postDataJSON() as { concept?: number; name?: string };
      const index = body.concept ?? 0;
      await route.fulfill({
        contentType: "application/json",
        body: JSON.stringify({
          name: body.name ?? "Lumen",
          candidates: [logoCandidate(index)],
          budget: { models: ["recraft-test"], perModel: 1, totalImages: 1, estimatedCostUsd: 0.08 },
        }),
      });
      return;
    }
    if (url.pathname === "/api/check") {
      const body = route.request().postDataJSON() as { names: string[] };
      await route.fulfill({
        contentType: "application/json",
        body: JSON.stringify({
          results: body.names.map((domain) => ({
            domain,
            available: domain.endsWith(".com") ? true : null,
            priceUsd: domain.endsWith(".com") ? 12 : null,
            checkedAt: "2026-10-25T00:00:00.000Z",
            source: "rdap",
          })),
        }),
      });
      return;
    }
    if (url.pathname === "/api/namespace") {
      const body = route.request().postDataJSON() as { name: string };
      await route.fulfill({
        contentType: "application/json",
        body: JSON.stringify({
          name: body.name,
          namespaces: { github: "available", npm: "available", pypi: "unknown", docker: "taken" },
          checkedAt: "2026-10-25T00:00:00.000Z",
        }),
      });
      return;
    }
    await route.continue();
  });
}
