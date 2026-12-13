import type { Ai } from "@cloudflare/workers-types";
import {
  brandColorSchema,
  brandKitSchema,
  brandMessagingSchema,
  brandTypographySchema,
  type BrandColor,
  type BrandKit,
  type BrandPaletteOption,
} from "@domain-idea-agent/schemas";
import { startTimer } from "../../lib/metrics.ts";
import { normalizeBrandPalette } from "./palette.ts";
import {
  BRANDKIT_SYSTEM_FAST_V2,
  BRANDKIT_SYSTEM_V2,
  buildBrandKitUserPromptV2,
} from "../../../prompts/brandkit.v2.ts";
import type { BrandKitAdapter, BrandKitInput, BrandKitResult, LlmAdapterOptions } from "./types.ts";

/**
 * LLM brand-kit adapter (binding: Notion "Logo Identity Spec — Jul 19, 2026";
 * docs/branding.md; spec §implementation + §14).
 *
 * Prompt v2 (Oct 25, 2026) — exactly three colorways plus naming strategy,
 * audience, promise, and launch messaging. The adapter validates the complete
 * shape and lifts the SELECTED palette (= paletteOptions[0].palette) into
 * `kit.palette`; the full options list travels through `paletteOptions`.
 *
 * Mirrors the name-gen call shape (core/namegen.ts):
 *
 *   env.AI.run(
 *     c.env.BRANDKIT_MODEL ?? c.env.NAMEGEN_MODEL ?? '@cf/moonshotai/kimi-k2.6',
 *     { messages, response_format:{type:'json_object'},
 *       chat_template_kwargs:{thinking:false}, temperature:0.6 },
 *     { gateway: { id: c.env.AI_GATEWAY_ID } }   // 3rd arg; omitted when no gateway
 *   )
 *
 * Kimi K2.6 (and GLM) are reasoning models: `response_format json_object` +
 * `chat_template_kwargs.thinking:false` is REQUIRED (content is empty
 * otherwise; verified for name-gen).
 *
 * RETRY POLICY (binding — mirrors logo/recraft.ts "no auto-retry on ambiguous
 * network failure", with ONE narrow exception): the adapter retries exactly ONCE
 * when the model returns MALFORMED JSON (unparseable / schema-invalid). A
 * network ambiguity, a thrown upstream error, or a timeout propagates
 * immediately — the caller surfaces it as a 503. The malformed-JSON retry is
 * safe because it spends no money (Kimi is a cheap Workers AI call) and the
 * failure mode is deterministic model slop that a fresh sample often fixes.
 *
 * DEFENSIVE PARSING: the binding may return ANY of the response shapes the
 * name-gen path already handles; `responseText` walks the same branches as
 * core/namegen.ts + core/enrich/web-analysis.ts.
 */

/**
 * Default model. The orchestrator resolves BRANDKIT_MODEL ?? NAMEGEN_MODEL ??
 * this constant before constructing the adapter, so the env precedence lives in
 * one place (the route) and the adapter stays pure to its constructor args.
 */
export const DEFAULT_BRANDKIT_MODEL = "@cf/moonshotai/kimi-k2.6";

/** Prefix used to tag malformed-JSON errors so the retry guard can recognize them. */
export const MALFORMED_JSON_ERROR_PREFIX = "brandkit: invalid JSON";

/**
 * Exact number of colorways in the v2 contract. Three intentional alternatives
 * are more useful than the old eight-option, partially truncated response.
 */
const PALETTE_OPTIONS_COUNT = 3;

/** Pull the response text out of whichever envelope the binding returned. */
function responseText(response: unknown): string {
  // Workers AI response shapes vary slightly by model/runtime version. Same
  // defensive walk as core/namegen.ts + core/enrich/web-analysis.ts.
  const value = response as {
    result?: {
      response?: string;
      choices?: { message?: { content?: string } }[];
    };
    response?: string;
    choices?: { message?: { content?: string } }[];
  };
  return (
    value?.result?.response ??
    value?.response ??
    value?.result?.choices?.[0]?.message?.content ??
    value?.choices?.[0]?.message?.content ??
    ""
  );
}

/**
 * Parse the model's JSON loosely: try a direct parse first, then strip code
 * fences / surrounding prose and re-extract the outermost {...} block. Returns
 * null when no JSON object can be recovered — the caller treats null as a
 * malformed-JSON failure (the single retry trigger).
 */
export function parseJsonLoose(text: string): unknown {
  // Strip ```json ... ``` / ``` fences the model sometimes wraps around the
  // object despite response_format json_object.
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? (fenced[1] ?? text) : text;
  try {
    return JSON.parse(candidate);
  } catch {
    const m = candidate.match(/\{[\s\S]*\}/);
    if (m) {
      try {
        return JSON.parse(m[0]!);
      } catch {
        return null;
      }
    }
    return null;
  }
}

/**
 * zod-validate the parsed JSON against the Phase B brand-kit shape:
 *   - paletteOptions: array of {id,label,palette(min 4 roles),rationale?},
 *     length >= MIN_PALETTE_OPTIONS.
 *   - typography, tagline, voice, positioning, conceptName (the rest of the
 *     kit) — same rules as before.
 *
 * Returns the typed kit (with `palette` lifted from paletteOptions[0]) AND the
 * full paletteOptions list. Throws a tagged Error
 * (MALFORMED_JSON_ERROR_PREFIX) on failure so the retry guard can distinguish
 * a malformed-JSON retry from a network throw.
 */
export function validateBrandKit(parsed: unknown): { kit: BrandKit; paletteOptions: BrandPaletteOption[] } {
  if (typeof parsed !== "object" || parsed === null) {
    throw new Error(`${MALFORMED_JSON_ERROR_PREFIX} (root is not an object)`);
  }
  const obj = parsed as Record<string, unknown>;

  // paletteOptions — the new primary palette carrier.
  const rawOptions = obj.paletteOptions;
  if (!Array.isArray(rawOptions) || rawOptions.length !== PALETTE_OPTIONS_COUNT) {
    throw new Error(
      `${MALFORMED_JSON_ERROR_PREFIX} (paletteOptions: expected exactly ${PALETTE_OPTIONS_COUNT} options, got ${
        Array.isArray(rawOptions) ? rawOptions.length : typeof rawOptions
      })`,
    );
  }

  // Validate each option structurally. brandColorSchema is reused per color so
  // we get the same hex/role rules as the legacy kit.palette.
  const paletteOptions: BrandPaletteOption[] = [];
  const issues: string[] = [];
  for (let i = 0; i < rawOptions.length; i++) {
    const opt = rawOptions[i] as unknown;
    if (typeof opt !== "object" || opt === null) {
      issues.push(`paletteOptions[${i}]: not an object`);
      continue;
    }
    const o = opt as Record<string, unknown>;
    const id = typeof o.id === "string" ? o.id.trim() : "";
    const label = typeof o.label === "string" ? o.label.trim() : "";
    if (id.length === 0) issues.push(`paletteOptions[${i}].id: missing`);
    if (label.length === 0) issues.push(`paletteOptions[${i}].label: missing`);
    if (!Array.isArray(o.palette)) {
      issues.push(`paletteOptions[${i}].palette: not an array`);
      continue;
    }
    const palette: BrandColor[] = [];
    for (let j = 0; j < o.palette.length; j++) {
      const c = brandColorSchema.safeParse(o.palette[j]);
      if (c.success) palette.push(c.data);
      else issues.push(`paletteOptions[${i}].palette[${j}]: ${c.error.issues[0]?.message ?? "invalid"}`);
    }
    if (palette.length !== 5) {
      issues.push(`paletteOptions[${i}].palette: needs exactly 5 valid colors, got ${palette.length}`);
    }
    // Each option must contain all 5 required roles (the contract is "a full
    // role set per option" — the UI re-derives tokens/assets from a selected
    // option, so a missing role would break that path).
    const roles = new Set(palette.map((c) => c.role));
    for (const required of ["primary", "accent", "bg", "surface", "muted"] as const) {
      if (!roles.has(required)) {
        issues.push(`paletteOptions[${i}]: missing role ${required}`);
      }
    }
    if (roles.size !== palette.length) {
      issues.push(`paletteOptions[${i}]: roles must be unique`);
    }
    const rationale = typeof o.rationale === "string" && o.rationale.trim().length > 0 ? o.rationale.trim() : undefined;
    paletteOptions.push({
      id,
      label,
      palette,
      ...(rationale ? { rationale } : {}),
    });
  }

  if (issues.length > 0) {
    throw new Error(`${MALFORMED_JSON_ERROR_PREFIX} (${issues.slice(0, 5).join("; ")})`);
  }

  // Validate the rest of the kit fields with zod (typography / tagline / voice
  // / positioning / conceptName). Same gate as before; only palette is sourced
  // from paletteOptions[0] now.
  const typographyResult = brandTypographySchema.safeParse(obj.typography);
  if (!typographyResult.success) {
    throw new Error(
      `${MALFORMED_JSON_ERROR_PREFIX} (typography: ${typographyResult.error.issues[0]?.message ?? "invalid"})`,
    );
  }
  const tagline = typeof obj.tagline === "string" ? obj.tagline.trim() : "";
  if (tagline.length < 1 || tagline.length > 140) {
    throw new Error(`${MALFORMED_JSON_ERROR_PREFIX} (tagline: must be 1..140 chars)`);
  }
  if (!Array.isArray(obj.voice) || obj.voice.length < 3 || obj.voice.length > 5) {
    throw new Error(`${MALFORMED_JSON_ERROR_PREFIX} (voice: must be an array of 3..5 strings)`);
  }
  const voice = (obj.voice as unknown[]).map((v) => (typeof v === "string" ? v.trim() : "")).filter((v) => v.length > 0);
  if (voice.length < 3) {
    throw new Error(`${MALFORMED_JSON_ERROR_PREFIX} (voice: must have >=3 non-empty attributes)`);
  }
  const positioning = typeof obj.positioning === "string" ? obj.positioning.trim() : "";
  if (positioning.length < 1 || positioning.length > 300) {
    throw new Error(`${MALFORMED_JSON_ERROR_PREFIX} (positioning: must be 1..300 chars)`);
  }
  const conceptName =
    typeof obj.conceptName === "string" && obj.conceptName.trim().length > 0
      ? obj.conceptName.trim().slice(0, 80)
      : undefined;
  const nameRationale = typeof obj.nameRationale === "string" ? obj.nameRationale.trim() : "";
  if (nameRationale.length < 1 || nameRationale.length > 400) {
    throw new Error(`${MALFORMED_JSON_ERROR_PREFIX} (nameRationale: must be 1..400 chars)`);
  }
  const audience = typeof obj.audience === "string" ? obj.audience.trim() : "";
  if (audience.length < 1 || audience.length > 240) {
    throw new Error(`${MALFORMED_JSON_ERROR_PREFIX} (audience: must be 1..240 chars)`);
  }
  const brandPromise = typeof obj.brandPromise === "string" ? obj.brandPromise.trim() : "";
  if (brandPromise.length < 1 || brandPromise.length > 240) {
    throw new Error(`${MALFORMED_JSON_ERROR_PREFIX} (brandPromise: must be 1..240 chars)`);
  }
  const messagingResult = brandMessagingSchema.safeParse(obj.messaging);
  if (!messagingResult.success) {
    throw new Error(
      `${MALFORMED_JSON_ERROR_PREFIX} (messaging: ${messagingResult.error.issues[0]?.message ?? "invalid"})`,
    );
  }

  // Model color choices are creative input, not an accessibility guarantee.
  // Adjust only out-of-spec values so every returned colorway has a light,
  // raised surface and meets the text/graphic contrast floors before export.
  const normalizedOptions = paletteOptions.map((option) => ({
    ...option,
    palette: normalizeBrandPalette(option.palette),
  }));

  // SELECTED palette = paletteOptions[0].palette. The kit carries it so legacy
  // consumers (anything reading only `kit.palette`) keep working unchanged.
  const selectedPalette = normalizedOptions[0]!.palette;

  const kit: BrandKit = {
    palette: selectedPalette,
    typography: typographyResult.data,
    tagline,
    voice,
    positioning,
    ...(conceptName ? { conceptName } : {}),
    nameRationale,
    audience,
    brandPromise,
    messaging: messagingResult.data,
  };

  // Final guard: re-validate the assembled kit through the canonical schema so
  // any drift between this validator and brandKitSchema surfaces here, not in
  // the route. This is cheap and the failure mode is well-understood.
  const finalKit = brandKitSchema.safeParse(kit);
  if (!finalKit.success) {
    throw new Error(
      `${MALFORMED_JSON_ERROR_PREFIX} (assembled kit: ${finalKit.error.issues[0]?.message ?? "invalid"})`,
    );
  }

  return { kit: finalKit.data, paletteOptions: normalizedOptions };
}

/**
 * Hard caps matching the schema. The LLM is verbose and occasionally emits
 * rationale/tagline strings longer than the schema allows (observed live:
 * palette rationale >160 chars). Rather than fail the whole kit, TRUNCATE any
 * over-length string to its cap BEFORE validation — the kit still returns and
 * the contract stays tight. Structural errors (missing roles, bad hex, wrong
 * types) still fail normally.
 *
 * Phase B: clamps BOTH the new paletteOptions[].rationale/label/name/hex strings
 * AND the legacy top-level palette (older model samples still carry one).
 */
const BRANDKIT_STRING_CAPS = {
  colorName: 60,
  colorRationale: 400,
  font: 80,
  typeRationale: 600,
  tagline: 140,
  voice: 60,
  positioning: 300,
  conceptName: 80,
  nameRationale: 400,
  audience: 240,
  brandPromise: 240,
  headline: 120,
  subheadline: 240,
  cta: 40,
  optionId: 60,
  optionLabel: 80,
  optionRationale: 400,
} as const;

function clampString(s: unknown, max: number): unknown {
  if (typeof s !== "string") return s;
  return s.length > max ? s.slice(0, max) : s;
}

/** Clamp every color's name/rationale inside a palette array (mutates a copy). */
function clampPaletteColors(palette: unknown): unknown {
  if (!Array.isArray(palette)) return palette;
  return palette.map((c) => {
    if (c && typeof c === "object") {
      const cc = { ...(c as Record<string, unknown>) };
      cc.name = clampString(cc.name, BRANDKIT_STRING_CAPS.colorName);
      cc.rationale = clampString(cc.rationale, BRANDKIT_STRING_CAPS.colorRationale);
      return cc;
    }
    return c;
  });
}

/**
 * Coerce over-length strings in a parsed kit object down to the schema caps.
 * Phase B: walks paletteOptions[] AND the legacy top-level palette so old and
 * new model shapes both get clamped.
 */
export function clampBrandKit(parsed: unknown): unknown {
  if (typeof parsed !== "object" || parsed === null) return parsed;
  const p = { ...(parsed as Record<string, unknown>) };

  // Phase B primary: paletteOptions[].{id,label,rationale,palette[]}.
  if (Array.isArray(p.paletteOptions)) {
    p.paletteOptions = p.paletteOptions.map((opt) => {
      if (opt && typeof opt === "object") {
        const o = { ...(opt as Record<string, unknown>) };
        o.id = clampString(o.id, BRANDKIT_STRING_CAPS.optionId);
        o.label = clampString(o.label, BRANDKIT_STRING_CAPS.optionLabel);
        o.rationale = clampString(o.rationale, BRANDKIT_STRING_CAPS.optionRationale);
        o.palette = clampPaletteColors(o.palette);
        return o;
      }
      return opt;
    });
  }

  // Legacy: a top-level palette (older samples, or a model that emits both).
  if (Array.isArray(p.palette)) {
    p.palette = clampPaletteColors(p.palette);
  }

  if (p.typography && typeof p.typography === "object") {
    const t = { ...(p.typography as Record<string, unknown>) };
    t.display = clampString(t.display, BRANDKIT_STRING_CAPS.font);
    t.body = clampString(t.body, BRANDKIT_STRING_CAPS.font);
    t.mono = clampString(t.mono, BRANDKIT_STRING_CAPS.font);
    t.rationale = clampString(t.rationale, BRANDKIT_STRING_CAPS.typeRationale);
    p.typography = t;
  }
  p.tagline = clampString(p.tagline, BRANDKIT_STRING_CAPS.tagline);
  p.positioning = clampString(p.positioning, BRANDKIT_STRING_CAPS.positioning);
  if (Array.isArray(p.voice)) {
    p.voice = p.voice.map((v) => clampString(v, BRANDKIT_STRING_CAPS.voice));
  }
  p.conceptName = clampString(p.conceptName, BRANDKIT_STRING_CAPS.conceptName);
  p.nameRationale = clampString(p.nameRationale, BRANDKIT_STRING_CAPS.nameRationale);
  p.audience = clampString(p.audience, BRANDKIT_STRING_CAPS.audience);
  p.brandPromise = clampString(p.brandPromise, BRANDKIT_STRING_CAPS.brandPromise);
  if (p.messaging && typeof p.messaging === "object") {
    const m = { ...(p.messaging as Record<string, unknown>) };
    m.headline = clampString(m.headline, BRANDKIT_STRING_CAPS.headline);
    m.subheadline = clampString(m.subheadline, BRANDKIT_STRING_CAPS.subheadline);
    m.primaryCta = clampString(m.primaryCta, BRANDKIT_STRING_CAPS.cta);
    m.secondaryCta = clampString(m.secondaryCta, BRANDKIT_STRING_CAPS.cta);
    p.messaging = m;
  }
  return p;
}

/** True when `err` was tagged as a malformed-JSON failure by validateBrandKit. */
export function isMalformedJsonError(err: unknown): boolean {
  return (
    err instanceof Error && err.message.startsWith(MALFORMED_JSON_ERROR_PREFIX)
  );
}

/**
 * One LLM round-trip: build the prompt, call ai.run, extract text, parse +
 * validate. Throws a MALFORMED_JSON_ERROR_PREFIX error on bad JSON (the retry
 * trigger); rethrows anything else (network / upstream) verbatim.
 */
async function callOnce(
  ai: Ai,
  model: string,
  input: BrandKitInput,
  gatewayOpt: object | undefined,
): Promise<{ kit: BrandKit; paletteOptions: BrandPaletteOption[] }> {
  const user = buildBrandKitUserPromptV2(input);

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const raw: any = (await ai.run(
    // The Ai binding types model as a giant string union; cast at the
    // boundary, same pattern as core/namegen.ts.
    model as Parameters<typeof ai.run>[0],
    {
      messages: [
        // Issue #8 — fast mode keeps a trimmed prompt (2 directions) on top of
        // the v2 identity system: full mode = BRANDKIT_SYSTEM_V2 (three
        // colorways + naming strategy + launch messaging), fast = 2-direction
        // compact brief for clients with tight read timeouts.
        {
          role: "system",
          content: input.fast ? BRANDKIT_SYSTEM_FAST_V2 : BRANDKIT_SYSTEM_V2,
        },
        { role: "user", content: user },
      ],
      response_format: { type: "json_object" },
      // Kimi is a reasoning model: disable thinking so output lands in
      // `content` instead of `reasoning_content` (verified for name-gen).
      chat_template_kwargs: { thinking: false },
      temperature: 0.7,
      // Three full colorways plus strategy and launch messaging — keep enough
      // headroom for rationales without paying for the old eight-option brief.
      // Fast mode trims to two directions, so a smaller ceiling suffices.
      max_tokens: input.fast ? 4000 : 5000,
    },
    gatewayOpt as Parameters<typeof ai.run>[2],
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ) as any) ?? {};

  const text = responseText(raw);
  if (text.length === 0) {
    // Empty content is the signature of a reasoning model with thinking left
    // on, or a binding shape we did not anticipate. Treat it as malformed JSON
    // so the single retry fires; a persistent empty response surfaces as a 503.
    throw new Error(`${MALFORMED_JSON_ERROR_PREFIX} (empty response content)`);
  }
  const parsed = parseJsonLoose(text);
  if (parsed === null) {
    throw new Error(`${MALFORMED_JSON_ERROR_PREFIX} (no JSON object found)`);
  }
  return validateBrandKit(clampBrandKit(parsed));
}

export function createLlmBrandKitAdapter(opts: LlmAdapterOptions): BrandKitAdapter {
  return {
    name: "llm",
    async derive(input: BrandKitInput): Promise<BrandKitResult> {
      // `gateway` routes through the AI Gateway when configured (matches the
      // namegen / logo / web-analysis call pattern).
      const gatewayOpt = opts.gatewayId
        ? ({ gateway: { id: opts.gatewayId } } as object)
        : undefined;

      const timer = startTimer();
      try {
        const { kit, paletteOptions } = await callOnce(opts.ai, opts.model, input, gatewayOpt);
        return { kit, paletteOptions, latencyMs: timer.elapsedMs() };
      } catch (err) {
        // Retry EXACTLY ONCE, and only for malformed JSON. A network ambiguity
        // (ai.run rejected, timeout, ...) rethrows immediately — binding spec.
        if (!isMalformedJsonError(err)) throw err;
        const { kit, paletteOptions } = await callOnce(opts.ai, opts.model, input, gatewayOpt);
        return { kit, paletteOptions, latencyMs: timer.elapsedMs() };
      }
    },
  };
}
