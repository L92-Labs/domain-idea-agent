import { describe, expect, it, vi } from "vitest";
import type { Ai } from "@cloudflare/workers-types";
import {
  createLlmBrandKitAdapter,
  isMalformedJsonError,
  parseJsonLoose,
  validateBrandKit,
  clampBrandKit,
  MALFORMED_JSON_ERROR_PREFIX,
} from "../src/core/brandkit/llm.ts";
import {
  buildDeterministicAssets,
  isValidSvg,
} from "../src/core/brandkit/exports.ts";
import {
  buildTokens,
  buildTokensCss,
  buildTokensJson,
} from "../src/core/brandkit/tokens.ts";
import { buildBrandMd } from "../src/core/brandkit/brandmd.ts";
import { brandContrastRatio, normalizeBrandPalette } from "../src/core/brandkit/palette.ts";
import {
  brandKitCacheKey,
  readBrandKit,
  writeBrandKit,
} from "../src/core/brandkit/cache.ts";
import { deriveBrandKit } from "../src/core/brandkit/index.ts";
import {
  buildBrandKitUserPromptV2,
  BRANDKIT_SYSTEM_V2,
} from "../prompts/brandkit.v2.ts";
import type { BrandColor, BrandKit } from "@domain-idea-agent/schemas";

/**
 * Brand-kit adapter + exports + tokens + cache unit tests.
 *
 * CRITICAL §14 guardrail: these tests MUST NOT spend real money or fire a live
 * LLM call. We inject a fake `ai` binding whose `run` returns canned JSON. There
 * is NO live env.AI.run call anywhere in this file.
 *
 * Coverage:
 *   - LLM happy path -> full kit (palette hex valid, >=4 roles, typography,
 *     tagline<=80, voice 3-5).
 *   - Malformed JSON retried EXACTLY once, then throws a tagged error.
 *   - Network/upstream error is NOT retried (run called once, propagates).
 *   - Good-after-bad: malformed once then valid -> success (run called twice).
 *   - Deterministic exports preserve <svg>, recolor to kit accent, mono -> currentColor,
 *     inverse -> #ffffff, favicon = mark on bg tile.
 *   - Exports throw on a broken markSvg.
 *   - tokens.css / tokens.json reflect the palette + typography.
 *   - parseJsonLoose strips fences + extracts {...}.
 *   - validateBrandKit rejects missing roles / bad hex / short voice.
 *   - cache: round-trip; key is content-addressed by (name|idea|anchor).
 *   - deriveBrandKit cache hit returns cached:true and skips AI.run.
 *   - prompt builder encodes name + anchor hint + advisory idea.
 */

// A complete, valid kit the mock LLM "returns". All 5 roles present, valid hexes.
const FULL_KIT: BrandKit = {
  palette: [
    { role: "primary", hex: "#1a3a5c", name: "Deep Current", rationale: "ink for a nautical naming tool" },
    { role: "accent", hex: "#e07a3c", name: "Signal", rationale: "single highlight, restrained" },
    { role: "bg", hex: "#f5f2ec", name: "Paper", rationale: "warm presentation background" },
    { role: "surface", hex: "#ffffff", name: "Card", rationale: "raised surface" },
    { role: "muted", hex: "#6b7280", name: "Slate", rationale: "secondary text gray" },
  ],
  typography: { display: "Söhne", body: "Inter", mono: "JetBrains Mono", rationale: "humanist + grotesk pairing" },
  tagline: "Names worth owning.",
  voice: ["calm", "precise", "builder-first"],
  positioning: "A brand-identity companion for naming a product.",
  conceptName: "Signal & Current",
  nameRationale: "Tidewake suggests the clear path left after movement, a fitting metaphor for a name that carries a product forward.",
  audience: "Early-stage SaaS founders choosing a name before their first public launch.",
  brandPromise: "Turn a rough product idea into a clear, practical identity to launch with.",
  messaging: {
    headline: "Give your next product a name that leads somewhere.",
    subheadline: "Tidewake helps early-stage founders find an ownable name and shape a coherent identity around it.",
    primaryCta: "Name my product",
    secondaryCta: "See the process",
  },
};

// PHASE B — three DISTINCT palette options the mock LLM "returns". Each is a
// full role set; the families are visibly different (warm/cool/bold) so the
// "distinct families" contract is exercised. Option 0's palette mirrors
// FULL_KIT.palette so legacy assertions about the SELECTED palette still hold.
const WARM_PALETTE = FULL_KIT.palette;
const COOL_PALETTE = [
  { role: "primary", hex: "#0f2740", name: "Deep Sea", rationale: "cool authoritative ink" },
  { role: "accent", hex: "#3b8dbd", name: "Tide", rationale: "single restrained highlight" },
  { role: "bg", hex: "#eef3f7", name: "Mist", rationale: "cool presentation background" },
  { role: "surface", hex: "#ffffff", name: "Card", rationale: "raised surface" },
  { role: "muted", hex: "#5b6b78", name: "Slate", rationale: "secondary text gray" },
];
const BOLD_PALETTE = [
  { role: "primary", hex: "#111111", name: "Ink", rationale: "near-black anchor" },
  { role: "accent", hex: "#ff3b30", name: "Punch", rationale: "one saturated highlight" },
  { role: "bg", hex: "#f7f4ef", name: "Bone", rationale: "warm neutral ground" },
  { role: "surface", hex: "#ffffff", name: "Card", rationale: "raised surface" },
  { role: "muted", hex: "#6b6b6b", name: "Ash", rationale: "secondary text gray" },
];
const FULL_KIT_PALETTE_OPTIONS = [
  { id: "warm", label: "Warm & earthy", palette: WARM_PALETTE, rationale: "cozy human organic" },
  { id: "cool", label: "Cool & professional", palette: COOL_PALETTE, rationale: "calm trustworthy technical" },
  { id: "bold", label: "Bold & high-contrast", palette: BOLD_PALETTE, rationale: "confident modern punchy" },
];

/**
 * The full Phase-B LLM payload: paletteOptions + the shared non-palette kit
 * fields. This is what the mock ai.run returns as JSON.
 */
const FULL_LLM_PAYLOAD = {
  paletteOptions: FULL_KIT_PALETTE_OPTIONS,
  typography: FULL_KIT.typography,
  tagline: FULL_KIT.tagline,
  voice: FULL_KIT.voice,
  positioning: FULL_KIT.positioning,
  conceptName: FULL_KIT.conceptName,
  nameRationale: FULL_KIT.nameRationale,
  audience: FULL_KIT.audience,
  brandPromise: FULL_KIT.brandPromise,
  messaging: FULL_KIT.messaging,
};

// Canonical test mark (carries the binding palette colors so recolor is observable).
const TEST_MARK =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><circle cx="27" cy="38" r="15" fill="none" stroke="#18201d" stroke-width="6"/><line x1="42" y1="12" x2="42" y2="54" stroke="#18201d" stroke-width="6"/><circle cx="27" cy="23" r="5" fill="#2f7658"/></svg>';

/** Wrap a JSON string in the Workers AI `{result:{response}}` envelope (namegen shape). */
function aiResponse(jsonText: string): unknown {
  return { result: { response: jsonText } };
}

/** Build an adapter wired to a fake `ai.run` whose calls resolve to `raw` values in order. */
function adapterReturning(...raw: unknown[]): {
  adapter: ReturnType<typeof createLlmBrandKitAdapter>;
  runSpy: ReturnType<typeof vi.fn>;
} {
  let i = 0;
  const runSpy = vi.fn(async () => {
    const v = raw[i] ?? raw[raw.length - 1];
    i++;
    return v;
  });
  return {
    adapter: createLlmBrandKitAdapter({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ai: { run: runSpy as any } as unknown as Ai,
      model: "@cf/moonshotai/kimi-k2.6",
      gatewayId: "domainagent-dev",
    }),
    runSpy,
  };
}

const INPUT = { name: "tidewake", paletteAnchor: "forest" as const };

describe("LLM brand-kit adapter — happy path", () => {
  it("returns a full validated kit + paletteOptions", async () => {
    const { adapter, runSpy } = adapterReturning(aiResponse(JSON.stringify(FULL_LLM_PAYLOAD)));
    const r = await adapter.derive(INPUT);
    expect(r.kit.palette.length).toBeGreaterThanOrEqual(4);
    for (const c of r.kit.palette) {
      expect(c.hex).toMatch(/^#[0-9a-fA-F]{6}$/);
    }
    expect(r.kit.typography.display).toBe("Söhne");
    expect(r.kit.tagline.length).toBeLessThanOrEqual(80);
    expect(r.kit.voice.length).toBeGreaterThanOrEqual(3);
    expect(r.kit.voice.length).toBeLessThanOrEqual(5);
    expect(r.latencyMs).toBeGreaterThanOrEqual(0);
    expect(runSpy).toHaveBeenCalledTimes(1);

    // Phase B: paletteOptions are threaded through, and kit.palette is the
    // SELECTED option (paletteOptions[0].palette).
    expect(r.paletteOptions.length).toBe(3);
    expect(r.paletteOptions[0]!.id).toBe("warm");
    expect(r.paletteOptions[1]!.id).toBe("cool");
    expect(r.paletteOptions[2]!.id).toBe("bold");
    expect(r.kit.palette).toEqual(r.paletteOptions[0]!.palette);
  });

  it("passes the gateway id as the 3rd ai.run arg", async () => {
    const { adapter, runSpy } = adapterReturning(aiResponse(JSON.stringify(FULL_LLM_PAYLOAD)));
    await adapter.derive(INPUT);
    const calls = runSpy.mock.calls as unknown as unknown[][];
    const args = calls[0]!;
    expect(args[0]).toBe("@cf/moonshotai/kimi-k2.6");
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect((args as any[])[2]).toEqual({ gateway: { id: "domainagent-dev" } });
  });

  it("omits the 3rd arg when no gateway id is configured", async () => {
    const runSpy = vi.fn(async () => aiResponse(JSON.stringify(FULL_LLM_PAYLOAD)));
    const adapter = createLlmBrandKitAdapter({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ai: { run: runSpy as any } as unknown as Ai,
      model: "@cf/moonshotai/kimi-k2.6",
    });
    await adapter.derive(INPUT);
    const calls = runSpy.mock.calls as unknown as unknown[][];
    const args = calls[0]!;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect((args as any[])[2]).toBeUndefined();
  });

  it("sends response_format json_object + thinking:false + temperature ~0.7", async () => {
    const { adapter, runSpy } = adapterReturning(aiResponse(JSON.stringify(FULL_LLM_PAYLOAD)));
    await adapter.derive(INPUT);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const body = (runSpy.mock.calls[0] as any[])[1];
    expect(body.response_format).toEqual({ type: "json_object" });
    expect(body.chat_template_kwargs).toEqual({ thinking: false });
    expect(body.temperature).toBe(0.7);
    expect(body.messages[0].role).toBe("system");
    expect(body.messages[1].role).toBe("user");
  });
});

describe("LLM brand-kit adapter — retry policy", () => {
  it("retries ONCE on malformed JSON then succeeds (run called twice)", async () => {
    const { adapter, runSpy } = adapterReturning(
      "this is not json at all",
      aiResponse(JSON.stringify(FULL_LLM_PAYLOAD)),
    );
    const r = await adapter.derive(INPUT);
    expect(r.kit.palette.length).toBeGreaterThanOrEqual(4);
    expect(runSpy).toHaveBeenCalledTimes(2);
  });

  it("retries ONCE on schema-invalid JSON then succeeds", async () => {
    // Valid JSON object but missing required roles -> schema-invalid -> retry.
    const bad = { palette: [{ role: "primary", hex: "#000000" }] };
    const { adapter, runSpy } = adapterReturning(
      aiResponse(JSON.stringify(bad)),
      aiResponse(JSON.stringify(FULL_LLM_PAYLOAD)),
    );
    const r = await adapter.derive(INPUT);
    expect(r.kit.palette.length).toBe(5);
    expect(runSpy).toHaveBeenCalledTimes(2);
  });

  it("throws a tagged malformed-JSON error when the retry ALSO fails", async () => {
    const { adapter, runSpy } = adapterReturning(
      "still not json",
      "and again not json",
    );
    await expect(adapter.derive(INPUT)).rejects.toThrow(MALFORMED_JSON_ERROR_PREFIX);
    expect(runSpy).toHaveBeenCalledTimes(2);
  });

  it("does NOT retry on a network/upstream error (run called once, propagates)", async () => {
    const runSpy = vi.fn(async () => {
      throw new Error("network gone");
    });
    const adapter = createLlmBrandKitAdapter({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ai: { run: runSpy as any } as unknown as Ai,
      model: "@cf/moonshotai/kimi-k2.6",
    });
    await expect(adapter.derive(INPUT)).rejects.toThrow(/network gone/);
    expect(runSpy).toHaveBeenCalledTimes(1);
  });

  it("isMalformedJsonError recognizes the tag", () => {
    expect(isMalformedJsonError(new Error(`${MALFORMED_JSON_ERROR_PREFIX} (x)`))).toBe(true);
    expect(isMalformedJsonError(new Error("network gone"))).toBe(false);
    expect(isMalformedJsonError(null)).toBe(false);
  });
});

describe("parseJsonLoose", () => {
  it("parses a clean JSON object", () => {
    expect(parseJsonLoose('{"a":1}')).toEqual({ a: 1 });
  });

  it("strips ```json fences", () => {
    const out = parseJsonLoose("```json\n{\"a\":1}\n```");
    expect(out).toEqual({ a: 1 });
  });

  it("extracts the outermost {...} from surrounding prose", () => {
    const out = parseJsonLoose('Here is the kit:\n{"a":1}\nThanks!');
    expect(out).toEqual({ a: 1 });
  });

  it("returns null when no JSON object is recoverable", () => {
    expect(parseJsonLoose("no json here")).toBeNull();
  });
});

describe("validateBrandKit", () => {
  it("accepts a complete kit + lifts paletteOptions[0] into kit.palette", () => {
    const result = validateBrandKit(FULL_LLM_PAYLOAD);
    // SELECTED palette = first option after accessibility normalization.
    expect(result.kit.palette).toEqual(result.paletteOptions[0]!.palette);
    // All three options are returned with their strategy metadata.
    expect(result.paletteOptions.length).toBe(3);
    expect(result.paletteOptions[0]!.id).toBe("warm");
    expect(result.paletteOptions[1]!.id).toBe("cool");
    expect(result.paletteOptions[2]!.id).toBe("bold");
  });

  it("rejects when paletteOptions is missing", () => {
    const bad = { ...FULL_LLM_PAYLOAD, paletteOptions: undefined };
    expect(() => validateBrandKit(bad)).toThrow(/invalid JSON/);
  });

  it("rejects when paletteOptions has fewer than 2 options", () => {
    const bad = { ...FULL_LLM_PAYLOAD, paletteOptions: [FULL_KIT_PALETTE_OPTIONS[0]] };
    expect(() => validateBrandKit(bad)).toThrow(/invalid JSON/);
  });

  it("rejects an option whose palette has fewer than 4 colors", () => {
    // Drop two roles from the SECOND option's palette -> invalid.
    const bad = {
      ...FULL_LLM_PAYLOAD,
      paletteOptions: FULL_KIT_PALETTE_OPTIONS.map((o, i) =>
        i === 1
          ? {
              ...o,
              palette: o.palette.filter((c) => c.role !== "muted" && c.role !== "surface"),
            }
          : o,
      ),
    };
    expect(() => validateBrandKit(bad)).toThrow(/invalid JSON/);
  });

  it("rejects an option missing a required role", () => {
    // The second option lacks an accent role.
    const bad = {
      ...FULL_LLM_PAYLOAD,
      paletteOptions: FULL_KIT_PALETTE_OPTIONS.map((o, i) =>
        i === 1
          ? { ...o, palette: o.palette.filter((c) => c.role !== "accent") }
          : o,
      ),
    };
    expect(() => validateBrandKit(bad)).toThrow(/invalid JSON/);
  });

  it("rejects a bad hex in any option", () => {
    const bad = {
      ...FULL_LLM_PAYLOAD,
      paletteOptions: FULL_KIT_PALETTE_OPTIONS.map((o, i) =>
        i === 0
          ? {
              ...o,
              palette: o.palette.map((c) =>
                c.role === "primary" ? { ...c, hex: "not-a-hex" } : c,
              ),
            }
          : o,
      ),
    };
    expect(() => validateBrandKit(bad)).toThrow(/invalid JSON/);
  });

  it("rejects a voice with too few attributes", () => {
    const bad = { ...FULL_LLM_PAYLOAD, voice: ["calm"] };
    expect(() => validateBrandKit(bad)).toThrow(/invalid JSON/);
  });

  it("rejects missing launch messaging", () => {
    const bad = { ...FULL_LLM_PAYLOAD, messaging: undefined };
    expect(() => validateBrandKit(bad)).toThrow(/invalid JSON/);
  });

  it("preserves the naming strategy and launch messaging", () => {
    const result = validateBrandKit(FULL_LLM_PAYLOAD);
    expect(result.kit.nameRationale).toBe(FULL_KIT.nameRationale);
    expect(result.kit.audience).toBe(FULL_KIT.audience);
    expect(result.kit.brandPromise).toBe(FULL_KIT.brandPromise);
    expect(result.kit.messaging).toEqual(FULL_KIT.messaging);
  });

  it("rejects a tagline over 140 chars", () => {
    const bad = { ...FULL_LLM_PAYLOAD, tagline: "x".repeat(141) };
    expect(() => validateBrandKit(bad)).toThrow(/invalid JSON/);
  });

  it("clamps over-length rationale/tagline/option strings before validating (live model verbosity)", () => {
    const verbose = {
      ...FULL_LLM_PAYLOAD,
      tagline: "x".repeat(200),
      positioning: "y".repeat(400),
      paletteOptions: FULL_KIT_PALETTE_OPTIONS.map((o) => ({
        ...o,
        id: "i".repeat(200),
        label: "l".repeat(200),
        rationale: "r".repeat(500),
        palette: o.palette.map((c) => ({
          ...c,
          rationale: "z".repeat(500),
        })),
      })),
    };
    // clampBrandKit truncates to caps; validateBrandKit then passes.
    const result = validateBrandKit(clampBrandKit(verbose));
    expect(result.kit.tagline.length).toBe(140);
    expect(result.kit.positioning.length).toBe(300);
    expect(result.kit.palette[0]!.rationale?.length).toBe(400);
    // Option-level clamps also applied.
    expect(result.paletteOptions[0]!.id.length).toBe(60);
    expect(result.paletteOptions[0]!.label.length).toBe(80);
    expect(result.paletteOptions[0]!.rationale?.length).toBe(400);
  });
});

describe("palette accessibility normalization", () => {
  it("raises weak muted/accent contrast and makes the surface lighter than bg", () => {
    const palette = normalizeBrandPalette([
      { role: "primary", hex: "#1A1714" },
      { role: "accent", hex: "#D4853E" },
      { role: "bg", hex: "#F7F4F0" },
      { role: "surface", hex: "#F0EBE4" },
      { role: "muted", hex: "#7A7168" },
    ]);
    const byRole = new Map(palette.map((color) => [color.role, color.hex]));
    const bg = byRole.get("bg")!;
    const surface = byRole.get("surface")!;
    expect(brandContrastRatio(surface, bg)).toBeGreaterThan(1.03);
    expect(brandContrastRatio(byRole.get("primary")!, bg)).toBeGreaterThanOrEqual(7);
    expect(brandContrastRatio(byRole.get("primary")!, surface)).toBeGreaterThanOrEqual(7);
    expect(brandContrastRatio(byRole.get("muted")!, bg)).toBeGreaterThanOrEqual(4.5);
    expect(brandContrastRatio(byRole.get("muted")!, surface)).toBeGreaterThanOrEqual(4.5);
    expect(brandContrastRatio(byRole.get("accent")!, bg)).toBeGreaterThanOrEqual(3);
    expect(byRole.get("accent")).not.toBe("#d4853e");
    expect(palette.every((color) => color.hex === color.hex.toLowerCase())).toBe(true);
  });

  it("leaves an already compliant palette unchanged", () => {
    const input = [
      { role: "primary", hex: "#111111" },
      { role: "accent", hex: "#225577" },
      { role: "bg", hex: "#f5f2ec" },
      { role: "surface", hex: "#ffffff" },
      { role: "muted", hex: "#4a4a4a" },
    ] satisfies BrandColor[];
    expect(normalizeBrandPalette(input)).toEqual(input);
  });
});

describe("deterministic exports", () => {
  it("preserves <svg> on every output", () => {
    const a = buildDeterministicAssets(TEST_MARK, FULL_KIT.palette);
    expect(a.mark).toMatch(/^<svg/);
    expect(a.recoloredMark).toMatch(/^<svg/);
    expect(a.mono).toMatch(/^<svg/);
    expect(a.inverse).toMatch(/^<svg/);
    expect(a.favicon).toMatch(/^<svg/);
    // All close cleanly.
    expect(a.recoloredMark).toMatch(/<\/svg>$/);
    expect(a.favicon).toMatch(/<\/svg>$/);
  });

  it("recoloredMark is TWO-TONE: primary everywhere + accent on the smallest circle", () => {
    const a = buildDeterministicAssets(TEST_MARK, FULL_KIT.palette);
    // paintAll first unifies every concrete color to the kit primary (#1a3a5c):
    // the r=15 ring's stroke + the line's stroke are primary. The original model
    // colors (#18201d / #2f7658) are gone.
    expect(a.recoloredMark).toContain("#1a3a5c");
    expect(a.recoloredMark).not.toContain("#18201d");
    expect(a.recoloredMark).not.toContain("#2f7658");
    // Then the accent flip: the SMALLEST circle (r=5, the "selected dot") is
    // recolored to the kit accent (#e07a3c). Exactly ONE element carries the
    // accent — the two-tone contract.
    expect(a.recoloredMark).toContain("#e07a3c");
    const accentCount = (a.recoloredMark!.match(/#e07a3c/gi) ?? []).length;
    expect(accentCount).toBe(1);
    // Primary still paints the non-dot elements (ring + line), so it appears
    // MORE than once — the mark is genuinely two-tone, not solid accent.
    const primaryCount = (a.recoloredMark!.match(/#1a3a5c/gi) ?? []).length;
    expect(primaryCount).toBeGreaterThanOrEqual(2);
  });

  it("recoloredMark picks the smallest circle for the accent when several circles exist", () => {
    // Two filled circles: r=12 (big) and r=3 (small). The accent MUST land on
    // the r=3 circle only, leaving the r=12 circle primary — the spec's "one
    // selected dot" treatment, not a blanket accent swap.
    const twoDots =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">' +
      '<circle cx="32" cy="32" r="12" fill="#aaaaaa"/>' +
      '<circle cx="50" cy="14" r="3" fill="#bbbbbb"/>' +
      "</svg>";
    const a = buildDeterministicAssets(twoDots, FULL_KIT.palette);
    // The r=12 circle stays primary; the r=3 circle becomes accent.
    expect(a.recoloredMark).toContain('r="3"');
    expect(a.recoloredMark).toMatch(/<circle[^>]*r="3"[^>]*fill="#e07a3c"/);
    expect(a.recoloredMark).toMatch(/<circle[^>]*r="12"[^>]*fill="#1a3a5c"/);
    expect((a.recoloredMark!.match(/#e07a3c/gi) ?? []).length).toBe(1);
  });

  it("recoloredMark falls back to the LAST shape when the mark has no circle", () => {
    // No <circle> here — only a path and a rect. The accent heuristic falls
    // through to recoloring the LAST drawable shape (the rect) to accent.
    const noCircle =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">' +
      '<path d="M10 10 H50 V50 H10 Z" fill="#111111"/>' +
      '<rect x="20" y="20" width="8" height="8" fill="#222222"/>' +
      "</svg>";
    const a = buildDeterministicAssets(noCircle, FULL_KIT.palette);
    // Exactly one accent (on the rect, the last shape); the path stays primary.
    expect(a.recoloredMark).toContain("#e07a3c");
    expect((a.recoloredMark!.match(/#e07a3c/gi) ?? []).length).toBe(1);
    // The path's fill became primary (not accent).
    expect(a.recoloredMark).toMatch(/<path[^>]*fill="#1a3a5c"/);
    expect(a.recoloredMark).toMatch(/<rect[^>]*fill="#e07a3c"/);
  });

  it("recoloredMark stays SOLID primary when the kit has no accent role", () => {
    // Drop the accent role from the palette — the two-tone path is skipped and
    // the mark degrades gracefully to a solid primary variant.
    const noAccentPalette = FULL_KIT.palette.filter((c) => c.role !== "accent");
    const a = buildDeterministicAssets(TEST_MARK, noAccentPalette);
    expect(a.recoloredMark).toContain("#1a3a5c");
    expect(a.recoloredMark).not.toContain("#e07a3c");
  });

  it("recoloredMark recolors arbitrary model-chosen colors (not just the binding palette)", () => {
    // Simulates a Recraft output that picked its OWN palette (the default in
    // the concept-driven generator). The legacy named-color allowlist would
    // have left these untouched; paintAll must replace them.
    const colorful =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">' +
      '<circle cx="20" cy="20" r="10" fill="#d62246"/>' +
      '<rect x="30" y="30" width="20" height="20" stroke="#0f4c81" stroke-width="4" fill="none"/>' +
      "</svg>";
    const a = buildDeterministicAssets(colorful, FULL_KIT.palette);
    expect(a.recoloredMark).not.toContain("#d62246");
    expect(a.recoloredMark).not.toContain("#0f4c81");
    // The single circle becomes the accent; the rect's stroke is primary.
    expect(a.recoloredMark).toMatch(/<circle[^>]*fill="#e07a3c"/);
    expect(a.recoloredMark).toContain("#1a3a5c");
    // The `fill="none"` on the rect must be preserved.
    expect(a.recoloredMark).toMatch(/fill="none"/);
  });

  it("mono collapses every drawing color to currentColor", () => {
    const a = buildDeterministicAssets(TEST_MARK, FULL_KIT.palette);
    expect(a.mono).toContain("currentColor");
    expect(a.mono).not.toContain("#18201d");
    expect(a.mono).not.toContain("#2f7658");
  });

  it("inverse collapses every drawing color to #ffffff", () => {
    const a = buildDeterministicAssets(TEST_MARK, FULL_KIT.palette);
    expect(a.inverse).toContain("#ffffff");
    expect(a.inverse).not.toContain("#18201d");
    expect(a.inverse).not.toContain("#2f7658");
  });

  it("favicon places the mark on a rounded palette.bg tile", () => {
    const a = buildDeterministicAssets(TEST_MARK, FULL_KIT.palette);
    // Should contain a <rect> with the bg hex (#f5f2ec) and rounded corners.
    expect(a.favicon).toContain("<rect");
    expect(a.favicon).toContain("#f5f2ec");
    expect(a.favicon).toMatch(/rx=/);
  });

  it("throws on a broken markSvg (no closing tag)", () => {
    const broken = '<svg xmlns="http://www.w3.org/2000/svg"><circle/>';
    expect(() => buildDeterministicAssets(broken, FULL_KIT.palette)).toThrow(/<\/svg> close tag/);
  });

  it("isValidSvg is true for a valid mark and false otherwise", () => {
    expect(isValidSvg(TEST_MARK)).toBe(true);
    expect(isValidSvg("not svg")).toBe(false);
    expect(isValidSvg('<svg xmlns="http://www.w3.org/2000/svg">')).toBe(false);
  });

  it("mark passes through UNCHANGED", () => {
    const a = buildDeterministicAssets(TEST_MARK, FULL_KIT.palette);
    expect(a.mark).toBe(TEST_MARK);
  });
});

describe("tokens", () => {
  it("tokens.css emits a --brand-<role> var per palette color", () => {
    const css = buildTokensCss("tidewake", FULL_KIT);
    expect(css).toContain("--brand-primary: #1a3a5c");
    expect(css).toContain("--brand-accent: #e07a3c");
    expect(css).toContain("--brand-bg: #f5f2ec");
    expect(css).toContain("--brand-surface: #ffffff");
    expect(css).toContain("--brand-muted: #6b7280");
    expect(css).toContain("--brand-font-display: Söhne");
    expect(css).toContain("--brand-font-body: Inter");
    expect(css).toContain("--brand-font-mono: JetBrains Mono");
    expect(css).toContain(":root");
  });

  it("tokens.json carries the palette + typography shape", () => {
    const json = buildTokensJson("tidewake", FULL_KIT);
    const obj = JSON.parse(json) as {
      color: Record<string, { value: string }>;
      type: { display: string; body: string; mono: string };
      voice: string[];
      tagline: string;
    };
    // Non-null assertions: the kit we built guarantees primary + accent are set,
    // but Record<string,T> index access is `T | undefined` under
    // noUncheckedIndexedAccess. We built the object from FULL_KIT, so both exist.
    expect(obj.color.primary!.value).toBe("#1a3a5c");
    expect(obj.color.accent!.value).toBe("#e07a3c");
    expect(obj.type.display).toBe("Söhne");
    expect(obj.voice).toEqual(["calm", "precise", "builder-first"]);
    expect(obj.tagline).toBe("Names worth owning.");
  });

  it("buildTokens returns both strings", () => {
    const { css, json } = buildTokens("tidewake", FULL_KIT);
    expect(css).toContain("--brand-primary");
    expect(JSON.parse(json).color.accent.value).toBe("#e07a3c");
  });

  it("normalizes 3-digit hexes to 6-digit in tokens", () => {
    const kit: BrandKit = {
      ...FULL_KIT,
      palette: FULL_KIT.palette.map((c) =>
        c.role === "accent" ? { ...c, hex: "#e07" } : c,
      ) as BrandColor[],
    };
    const css = buildTokensCss("x", kit);
    expect(css).toContain("--brand-accent: #ee0077");
  });
});

describe("buildBrandMd", () => {
  it("renders the name as the H1 and includes tagline + concept", () => {
    const md = buildBrandMd("tidewake", FULL_KIT);
    expect(md.startsWith("# tidewake\n")).toBe(true);
    expect(md).toContain("> Names worth owning.");
    expect(md).toContain("**Concept:** Signal & Current");
  });

  it("includes strategy, homepage messaging, positioning, voice, and a palette table", () => {
    const md = buildBrandMd("tidewake", FULL_KIT);
    expect(md).toContain("## Direction");
    expect(md).toContain(FULL_KIT.nameRationale);
    expect(md).toContain(FULL_KIT.audience);
    expect(md).toContain(FULL_KIT.brandPromise);
    expect(md).toContain("## Homepage messaging");
    expect(md).toContain(FULL_KIT.messaging.headline);
    expect(md).toContain(FULL_KIT.messaging.primaryCta);
    expect(md).toContain("## Positioning");
    expect(md).toContain(FULL_KIT.positioning);
    expect(md).toContain("## Voice");
    for (const v of FULL_KIT.voice) {
      expect(md).toContain(`- ${v}`);
    }
    expect(md).toContain("## Palette");
    // Table header + one row per palette role, hex wrapped in backticks.
    expect(md).toContain("| Role | Hex | Name | Rationale |");
    expect(md).toContain("| primary | `#1a3a5c` | Deep Current |");
    expect(md).toContain("| accent | `#e07a3c` | Signal |");
    expect(md).toContain("| bg | `#f5f2ec` | Paper |");
  });

  it("lists the typography triple and the binding usage rules", () => {
    const md = buildBrandMd("tidewake", FULL_KIT);
    expect(md).toContain("## Typography");
    expect(md).toContain("**Display:** Söhne");
    expect(md).toContain("**Body:** Inter");
    expect(md).toContain("**Mono:** JetBrains Mono");
    expect(md).toContain("## Usage");
    // docs/branding.md §7 phrasing — stable, human-authored.
    expect(md).toMatch(/Minimum size.*16 px/);
    expect(md).toMatch(/Clear space.*mark height/);
    expect(md).toMatch(/Prohibited.*stretching/);
  });

  it("is pure: identical inputs yield identical output", () => {
    expect(buildBrandMd("tidewake", FULL_KIT)).toBe(buildBrandMd("tidewake", FULL_KIT));
  });

  it("omits the concept line when conceptName is absent", () => {
    const kit: BrandKit = { ...FULL_KIT, conceptName: undefined };
    const md = buildBrandMd("x", kit);
    expect(md).not.toMatch(/\*\*Concept:\*\*/);
  });

  it("sanitizes markdown-breaking characters out of model values", () => {
    // A hostile name (leading # to forge a heading) and a palette rationale
    // containing a pipe (would split the table cell) + newlines + backticks.
    const hostile: BrandKit = {
      ...FULL_KIT,
      palette: FULL_KIT.palette.map((c) =>
        c.role === "primary"
          ? { ...c, name: "Ink|`code`", rationale: "line1\nline2|still" }
          : c,
      ) as BrandColor[],
    };
    const md = buildBrandMd("### evil", hostile);
    // The leading ### is stripped so it cannot replace the H1.
    expect(md.startsWith("# evil\n")).toBe(true);
    // No raw pipe inside the primary row's cells beyond the column separators,
    // and no backtick-surrounded model value escaped into a code span mid-cell.
    const primaryRow = md.split("\n").find((l) => l.startsWith("| primary |"))!;
    // The row has exactly 4 cell-separators after the leading one => 4 cells.
    expect(primaryRow.match(/\|/g)!.length).toBe(5);
    expect(primaryRow).not.toContain("`code`");
    // Newlines in the rationale are collapsed (the value stays on one row).
    expect(primaryRow).toContain("line1 line2 still");
  });
});

describe("brand-kit KV cache", () => {
  it("writeBrandKit then readBrandKit round-trips the payload", async () => {
    const kv = makeKv();
    const key = "brandkit:v1:abc";
    await writeBrandKit(kv, key, JSON.stringify(FULL_KIT));
    expect(await readBrandKit(kv, key)).toBe(JSON.stringify(FULL_KIT));
  });

  it("readBrandKit returns null on miss", async () => {
    const kv = makeKv();
    expect(await readBrandKit(kv, "brandkit:v1:never")).toBeNull();
  });

  it("cache key changes when name / idea / anchor change", async () => {
    const base = { name: "tidewake", idea: "surf app", paletteAnchor: "forest" as const };
    const k1 = await brandKitCacheKey(base);
    const k2 = await brandKitCacheKey({ ...base, name: "other" });
    const k3 = await brandKitCacheKey({ ...base, idea: "kite app" });
    const k4 = await brandKitCacheKey({ ...base, paletteAnchor: "slate" as const });
    expect(k2).not.toBe(k1);
    expect(k3).not.toBe(k1);
    expect(k4).not.toBe(k1);
    // Same inputs -> same key.
    expect(await brandKitCacheKey(base)).toBe(k1);
  });

  it("cache key is case-insensitive on name/idea", async () => {
    const upper = await brandKitCacheKey({ name: "TIDEWAKE", idea: "Surf App", paletteAnchor: "forest" });
    const lower = await brandKitCacheKey({ name: "tidewake", idea: "surf app", paletteAnchor: "forest" });
    expect(upper).toBe(lower);
  });

  it("writeBrandKit never throws on KV failure (logs only)", async () => {
    const broken: KVNamespace = {
      async put() {
        throw new Error("kv gone");
      },
      async get() {
        return null;
      },
    } as unknown as KVNamespace;
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await writeBrandKit(broken, "brandkit:x", "{}");
    expect(errSpy).toHaveBeenCalled();
    errSpy.mockRestore();
  });
});

describe("deriveBrandKit — orchestrator", () => {
  it("cache hit returns cached:true and skips AI.run", async () => {
    const kv = makeKv();
    // Seed the cache with a complete response (assets stripped, as the
    // orchestrator stores them mark-agnostically). Phase B: paletteOptions
    // travel in the cached payload so a cache hit returns the same option set.
    const seeded = {
      name: "tidewake",
      kit: FULL_KIT,
      paletteOptions: FULL_KIT_PALETTE_OPTIONS,
      tokensCss: "--brand-primary: #1a3a5c;",
      tokensJson: "{}",
      assets: {},
      usage: { minSize: 16, clearSpace: 1, prohibited: [] },
      cached: false,
    };
    const key = await brandKitCacheKey({ name: "tidewake", paletteAnchor: "surprise" });
    await writeBrandKit(kv, key, JSON.stringify(seeded));

    const runSpy = vi.fn(async () => aiResponse(JSON.stringify(FULL_LLM_PAYLOAD)));
    const res = await deriveBrandKit(
      {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        CACHE: kv as any,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        AI: { run: runSpy as any } as any,
      },
      { name: "tidewake", paletteAnchor: "surprise" },
    );
    expect(res.cached).toBe(true);
    expect(res.kit.palette.length).toBe(5);
    expect(res.paletteOptions.length).toBe(3);
    expect(runSpy).toHaveBeenCalledTimes(0);
  });

  it("cache hit re-derives exports when a markSvg is now supplied", async () => {
    const kv = makeKv();
    const seeded = {
      name: "tidewake",
      kit: FULL_KIT,
      paletteOptions: FULL_KIT_PALETTE_OPTIONS,
      tokensCss: "--brand-primary: #1a3a5c;",
      tokensJson: "{}",
      assets: {},
      usage: { minSize: 16, clearSpace: 1, prohibited: [] },
      cached: false,
    };
    const key = await brandKitCacheKey({ name: "tidewake", paletteAnchor: "surprise" });
    await writeBrandKit(kv, key, JSON.stringify(seeded));

    const runSpy = vi.fn(async () => aiResponse(JSON.stringify(FULL_LLM_PAYLOAD)));
    const res = await deriveBrandKit(
      {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        CACHE: kv as any,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        AI: { run: runSpy as any } as any,
      },
      { name: "tidewake", paletteAnchor: "surprise", markSvg: TEST_MARK },
    );
    expect(res.cached).toBe(true);
    // Exports were re-derived from the cached kit + new mark.
    expect(res.assets.recoloredMark).toMatch(/^<svg/);
    expect(res.assets.favicon).toMatch(/^<svg/);
    expect(res.paletteOptions.length).toBe(3);
    expect(runSpy).toHaveBeenCalledTimes(0);
  });

  it("live derivation returns cached:false, writes KV, and emits the kit", async () => {
    const kv = makeKv();
    const runSpy = vi.fn(async () => aiResponse(JSON.stringify(FULL_LLM_PAYLOAD)));
    const res = await deriveBrandKit(
      {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        CACHE: kv as any,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        AI: { run: runSpy as any } as any,
      },
      { name: "tidewake", idea: "surf app", paletteAnchor: "forest", markSvg: TEST_MARK },
    );
    expect(res.cached).toBe(false);
    expect(res.name).toBe("tidewake");
    expect(res.kit.conceptName).toBe("Signal & Current");
    expect(res.assets.recoloredMark).toContain("#1a3a5c");
    expect(res.tokensCss).toContain("--brand-primary");
    expect(res.usage.minSize).toBe(16);
    expect(runSpy).toHaveBeenCalledTimes(1);
    // Phase B: paletteOptions ride along in the response + cached payload.
    expect(res.paletteOptions.length).toBe(3);
    expect(res.paletteOptions[0]!.id).toBe("warm");
    // KV should now hold a cache entry (mark-agnostic) carrying the options.
    const key = await brandKitCacheKey({ name: "tidewake", idea: "surf app", paletteAnchor: "forest" });
    const stored = await readBrandKit(kv, key);
    expect(stored).not.toBeNull();
    const reparsed = JSON.parse(stored!) as { paletteOptions: unknown[] };
    expect(reparsed.paletteOptions.length).toBe(3);
  });

  it("throws (fail-closed) when the AI binding is missing", async () => {
    const kv = makeKv();
    await expect(
      deriveBrandKit(
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        { CACHE: kv as any },
        { name: "tidewake", paletteAnchor: "surprise" },
      ),
    ).rejects.toThrow(/AI binding is missing/);
  });

  it("throws (fail-closed) on persistent LLM failure, and does NOT cache", async () => {
    const kv = makeKv();
    const runSpy = vi.fn(async () => "garbage both times");
    await expect(
      deriveBrandKit(
        {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          CACHE: kv as any,
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          AI: { run: runSpy as any } as any,
        },
        { name: "tidewake", paletteAnchor: "surprise" },
      ),
    ).rejects.toThrow(MALFORMED_JSON_ERROR_PREFIX);
    // Retry happened (2 calls), nothing cached.
    expect(runSpy).toHaveBeenCalledTimes(2);
    const key = await brandKitCacheKey({ name: "tidewake", paletteAnchor: "surprise" });
    expect(await readBrandKit(kv, key)).toBeNull();
  });
});

describe("prompt builder", () => {
  it("includes the brand name + anchor hint + product context", () => {
    const p = buildBrandKitUserPromptV2({ name: "tidewake", idea: "surf forecasting", paletteAnchor: "forest" });
    expect(p).toContain('"tidewake"');
    expect(p).toMatch(/forest|botanical/i);
    expect(p).toMatch(/Product context/i);
    expect(p).toContain("surf forecasting");
  });

  it("does not invent a product brief when no idea is supplied", () => {
    const p = buildBrandKitUserPromptV2({ name: "x", paletteAnchor: "surprise" });
    expect(p).toMatch(/No product description was supplied/i);
  });

  it("'surprise' anchor leaves the choice open", () => {
    const p = buildBrandKitUserPromptV2({ name: "x", paletteAnchor: "surprise" });
    expect(p).toMatch(/free creative choice/i);
  });

  it("each named anchor biases the named family", () => {
    const slate = buildBrandKitUserPromptV2({ name: "x", paletteAnchor: "slate" });
    const clay = buildBrandKitUserPromptV2({ name: "x", paletteAnchor: "clay" });
    expect(slate).toMatch(/slate/i);
    expect(clay).toMatch(/clay|terracotta/i);
  });

  it("SYSTEM prompt demands strict JSON + forbids neon/AI clichés", () => {
    expect(BRANDKIT_SYSTEM_V2).toMatch(/STRICT JSON/i);
    expect(BRANDKIT_SYSTEM_V2).toMatch(/NO neon/i);
    expect(BRANDKIT_SYSTEM_V2).toMatch(/AI clichés/i);
    expect(BRANDKIT_SYSTEM_V2).toMatch(/primary.*accent.*bg.*surface.*muted/s);
  });

  it("SYSTEM prompt demands three colorways + strategy and messaging", () => {
    expect(BRANDKIT_SYSTEM_V2).toMatch(/paletteOptions/i);
    expect(BRANDKIT_SYSTEM_V2).toMatch(/exactly 3 paletteOptions/i);
    expect(BRANDKIT_SYSTEM_V2).toMatch(/nameRationale/i);
    expect(BRANDKIT_SYSTEM_V2).toMatch(/brandPromise/i);
    expect(BRANDKIT_SYSTEM_V2).toMatch(/messaging/i);
    expect(BRANDKIT_SYSTEM_V2).toMatch(/genuinely different/i);
  });

  it("PHASE B — user prompt asks for three distinctly different options", () => {
    const p = buildBrandKitUserPromptV2({ name: "x", paletteAnchor: "surprise" });
    expect(p).toMatch(/THREE distinctly different palette options/i);
  });
});

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

/** in-memory KVNamespace stub for the cache tests. */
function makeKv(): KVNamespace {
  const values = new Map<string, string>();
  return {
    get: vi.fn(async (key: string) => values.get(key) ?? null),
    put: vi.fn(async (key: string, value: string, opts?: { expirationTtl?: number }) => {
      values.set(key, value);
      void opts;
    }),
  } as unknown as KVNamespace;
}

describe("fast mode (issue #8)", () => {
  it("uses the trimmed fast system prompt (2 directions) when input.fast is set", async () => {
    const { adapter, runSpy } = adapterReturning(
      aiResponse(JSON.stringify(FULL_LLM_PAYLOAD)),
    );
    const out = await adapter.derive({ ...INPUT, fast: true });
    expect(out.kit.palette.length).toBeGreaterThanOrEqual(4);
    const system = (runSpy.mock.calls[0]?.[1] as {
      messages: { role: string; content: string }[];
    }).messages[0]!.content;
    // v2 world: fast = TWO colorways (v1's "2 elements" wording is gone).
    expect(system).toContain("TWO genuinely different colorways");
    expect(system).not.toContain("THREE genuinely different colorways");
    // Token budget halves in fast mode.
    expect((runSpy.mock.calls[0]?.[1] as { max_tokens: number }).max_tokens).toBe(4000);
  });

  it("keeps the full 8-direction prompt by default", async () => {
    const { adapter, runSpy } = adapterReturning(
      aiResponse(JSON.stringify(FULL_LLM_PAYLOAD)),
    );
    await adapter.derive({ ...INPUT });
    const system = (runSpy.mock.calls[0]?.[1] as {
      messages: { role: string; content: string }[];
    }).messages[0]!.content;
    // v2 world: default = THREE colorways at the 5000-token ceiling.
    expect(system).toContain("THREE genuinely different colorways");
    expect(system).not.toContain("TWO genuinely different colorways");
    expect((runSpy.mock.calls[0]?.[1] as { max_tokens: number }).max_tokens).toBe(5000);
  });

  it("caches fast and full kits under different keys", async () => {
    const a = await brandKitCacheKey({ name: "naminx", paletteAnchor: "forest" });
    const b = await brandKitCacheKey({ name: "naminx", paletteAnchor: "forest", fast: true });
    expect(a).not.toBe(b);
  });
});
