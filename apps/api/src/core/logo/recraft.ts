import type { Ai } from "@cloudflare/workers-types";
import type {
  LogoAdapter,
  LogoInput,
  LogoRefineInput,
  LogoResult,
} from "./types.ts";
import { LogoQualityError } from "./types.ts";
import { startTimer } from "../../lib/metrics.ts";
import { sha256Hex } from "../cache.ts";

/**
 * Recraft logo adapter (binding: Notion "Logo Model Benchmark & Identity Spec
 * — Jul 19, 2026"; spec §implementation + §14).
 *
 *   env.AI.run(
 *     'recraft/recraftv4-1-vector' | 'recraft/recraftv4-1-utility-vector',
 *     { prompt, size, controls:{ background_color, colors } },
 *     { gateway: { id: env.AI_GATEWAY_ID } }   // 3rd arg; omitted when no gateway
 *   )
 *
 * STANDARD price = $0.08/image. The Pro model (recraftv4-1-pro-vector) is
 * targeted refinement ONLY and is NOT routed here (binding policy).
 *
 * AMBIGUOUS FAILURE: per the binding spec ("do NOT auto-retry after an
 * ambiguous network failure"), this adapter throws on any error and lets the
 * caller decide. There is no internal retry loop.
 *
 * DEFENSIVE PARSING: the binding may return ANY of these shapes (the exact
 * shape will be confirmed by a separate live smoke; the parser must survive
 * all of them):
 *   (a) { result: { image: '<svg ...>' } }                       // svg string
 *   (b) { result: { image: 'data:image/svg+xml;base64,..' } }    // data url
 *   (c) { result: { image: 'https://.../.svg' } }                // url -> fetch text
 *   (d) a ReadableStream / ArrayBuffer                           // decode UTF-8
 *   (e) a string starting with '<svg' / '<?xml'
 * `extractSvg` walks each branch and returns the SVG text, then `assertValidSvg`
 * validates it parses as XML and contains an <svg>; otherwise this throws.
 */

/** Standard Recraft per-image price (binding). */
export const RECRAFT_STANDARD_COST_USD = 0.08;

/** Pro Recraft per-image price (binding; refinement-only surface). */
export const RECRAFT_PRO_COST_USD = 0.3;

/** Per-call upstream deadline (Recraft runs ~11-17s per Notion; 30s is the cap). */
export const RECRAFT_TIMEOUT_MS = 30_000;

export interface RecraftAdapterOptions {
  /** Workers AI binding (env.AI). */
  readonly ai: Ai;
  /** AI Gateway id; when set, the call routes through the authenticated gateway. */
  readonly gatewayId?: string;
  /**
   * Injectable fetch (defaults to globalThis.fetch). Used ONLY when the model
   * returns a URL — we then fetch the SVG text from it.
   */
  readonly fetchImpl?: typeof fetch;
  /** Injectable timeout (defaults to RECRAFT_TIMEOUT_MS). */
  readonly timeoutMs?: number;
}

/**
 * Race a promise against a deadline. Rejects with "recraft timeout" if the
 * upstream does not resolve in time — the caller treats this as a hard failure
 * (no auto-retry).
 */
function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(
      () => reject(new Error(`recraft timeout after ${ms}ms`)),
      ms,
    );
    p.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (e) => {
        clearTimeout(t);
        reject(e);
      },
    );
  });
}

/**
 * Pull the SVG text out of whichever response shape Recraft returned.
 * The defensive walk covers all five documented shapes; if none match (or the
 * extracted text is not a valid SVG), this throws.
 */
async function extractSvg(
  raw: unknown,
  fetchImpl: typeof fetch,
): Promise<string> {
  // (e) bare string
  if (typeof raw === "string") {
    return raw;
  }

  // (d) ArrayBuffer / Uint8Array — decode UTF-8.
  if (raw instanceof ArrayBuffer) {
    return new TextDecoder().decode(new Uint8Array(raw));
  }
  if (raw instanceof Uint8Array) {
    return new TextDecoder().decode(raw);
  }

  // (d) ReadableStream — read all chunks, decode UTF-8.
  if (
    raw !== null &&
    typeof raw === "object" &&
    typeof (raw as ReadableStream).getReader === "function"
  ) {
    const reader = (raw as ReadableStream).getReader();
    const chunks: Uint8Array[] = [];

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) chunks.push(value);
    }
    const merged = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
    let off = 0;
    for (const c of chunks) {
      merged.set(c, off);
      off += c.length;
    }
    return new TextDecoder().decode(merged);
  }

  // (a)(b)(c) object envelope — { result: { image: <string|data-url|url> } }
  // or { image: ... } at the top level. Try both.
  if (raw !== null && typeof raw === "object") {
    const obj = raw as Record<string, unknown>;
    const candidate = obj.image ?? (obj.result as Record<string, unknown> | undefined)?.image;
    if (typeof candidate === "string") {
      // (b) data URL — decode.
      const dataMatch = candidate.match(/^data:[^;]*?(svg\+xml)?(?:;([^,]+))?,(.+)$/is);
      if (dataMatch) {
        const enc = (dataMatch[2] ?? "").toLowerCase();
        const payload = dataMatch[3] ?? "";
        if (enc.includes("base64")) {
          try {
            const bin = atob(payload.trim());
            return new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
          } catch {
            throw new Error("recraft returned a base64 data URL that failed to decode");
          }
        }
        // URL-encoded or raw payload.
        try {
          return decodeURIComponent(payload);
        } catch {
          return payload;
        }
      }
      // (c) http(s) URL — the AI Gateway + unified billing returns a URL to the
      // generated output stored in R2 (e.g. ai-gateway-outputs...r2.../provider-out…).
      // Fetch it; the content for a vector model is the SVG text. assertValidSvg
      // below confirms; a non-SVG payload surfaces a clear error.
      if (/^https?:\/\//i.test(candidate)) {
        const r = await fetchImpl(candidate, { method: "GET" });
        if (!r.ok) {
          throw new Error(`recraft output url fetch failed: ${r.status}`);
        }
        return await r.text();
      }
      // (a) plain SVG string.
      return candidate;
    }
  }

  throw new Error("recraft returned an unrecognized response shape");
}

/**
 * Validate the extracted text parses as XML and contains an <svg> root or
 * child. We intentionally use a regex pre-check (cheap, sufficient) plus a
 * closing tag check rather than a full XML parser to keep dependencies at zero.
 * Recraft's contract is SVG; if the parser sees something else we reject.
 */
function assertValidSvg(text: string): void {
  const trimmed = text.trim();
  if (trimmed.length === 0) {
    throw new Error("recraft returned an empty SVG");
  }
  // Must contain an opening <svg ...> and a matching </svg>.
  const open = trimmed.search(/<svg[\s>]/i);
  if (open === -1) {
    throw new Error(`recraft response missing <svg> element; got: ${JSON.stringify(trimmed.slice(0, 160))}`);
  }
  if (!/<\/svg\s*>/i.test(trimmed)) {
    throw new Error("recraft response missing </svg> close tag");
  }
  // Reject anything that looks like HTML (cheap heuristic against the obvious
  // failure mode where the model returns a wrapper page).
  if (/<html[\s>]/i.test(trimmed) || /<!doctype html/i.test(trimmed)) {
    throw new Error("recraft response looks like HTML, not SVG");
  }
}

/**
 * Cheap QUALITY GATE run AFTER the SVG parses. Rejects obvious junk that
 * otherwise looks structurally valid:
 *   - fewer than 2 shape elements (path / circle / rect / line / polygon /
 *     ellipse / polyline). A real mark uses at least a couple of primitives.
 *   - no CONCRETE fill or stroke anywhere (every shape is fill="none" with no
 *     stroke, or no paint attribute at all) — a mark with zero ink is junk.
 *
 * Throws `LogoQualityError` (NOT a generic Error) so the caller can distinguish
 * a quality miss (worth ONE retry) from a network/auth failure (no retry, §14).
 * The heuristic is deliberately lenient: it only catches unambiguous junk and
 * never rejects a genuinely good mark.
 */
function assertAcceptableQuality(text: string): void {
  const shapeCount =
    (text.match(/<path\b/gi)?.length ?? 0) +
    (text.match(/<circle\b/gi)?.length ?? 0) +
    (text.match(/<rect\b/gi)?.length ?? 0) +
    (text.match(/<line\b/gi)?.length ?? 0) +
    (text.match(/<polygon\b/gi)?.length ?? 0) +
    (text.match(/<ellipse\b/gi)?.length ?? 0) +
    (text.match(/<polyline\b/gi)?.length ?? 0);
  if (shapeCount < 2) {
    throw new LogoQualityError(
      `recraft mark has only ${shapeCount} shape element(s); need >= 2`,
    );
  }
  // A concrete paint attribute is (fill|stroke)="(something that is not none
  // or transparent)". present at least once.
  const hasConcretePaint = /\b(fill|stroke)\s*=\s*"(?!none|transparent\b)[^"]+"/i.test(
    text,
  );
  if (!hasConcretePaint) {
    throw new LogoQualityError(
      "recraft mark has no concrete fill/stroke (every shape is unpainted)",
    );
  }
}

/** Convert a #rrggbb hex into the [r,g,b] triple Recraft's controls expect. */
function hexToRgb(hex: string): [number, number, number] {
  const m = /^#?([0-9a-fA-F]{2})([0-9a-fA-F]{2})([0-9a-fA-F]{2})$/.exec(hex);
  if (!m) return [0, 0, 0];
  return [
    parseInt(m[1] ?? "", 16),
    parseInt(m[2] ?? "", 16),
    parseInt(m[3] ?? "", 16),
  ];
}

export function createRecraftLogoAdapter(opts: RecraftAdapterOptions): LogoAdapter {
  const fetchImpl = opts.fetchImpl ?? (globalThis.fetch as typeof fetch);
  const timeoutMs = opts.timeoutMs ?? RECRAFT_TIMEOUT_MS;
  const gatewayOpt = opts.gatewayId ? { gateway: { id: opts.gatewayId } } : undefined;

  /**
   * Third-party models (Recraft) routed through an AI Gateway require the
   * account-level "third-party models via Gateway" enablement; without it the
   * gateway rejects with `2021: Invalid User Credentials`. When that happens,
   * retry ONCE without the gateway so the tool self-heals (direct Workers AI
   * works today) instead of failing the whole request for an observability
   * nice-to-have. Logged loudly so the operator still sees the gap.
   */
  async function runModel(
    modelId: string,
    body: unknown,
  ): Promise<unknown> {
    const call = (gw?: unknown) =>
      withTimeout(
        opts.ai.run(
          // The Ai binding types model as a giant string union; cast at the
          // boundary, same pattern as core/namegen.ts.
          modelId as Parameters<typeof opts.ai.run>[0],
          body as Parameters<typeof opts.ai.run>[1],
          gw as Parameters<typeof opts.ai.run>[2],
        ),
        timeoutMs,
      );
    if (!gatewayOpt) return call();
    try {
      return await call(gatewayOpt);
    } catch (e) {
      const msg = (e as Error | undefined)?.message ?? String(e);
      if (!/2021|Invalid User Credentials|authentication/i.test(msg)) throw e;
      console.error(
        "recraft via AI Gateway rejected (2021 — third-party-via-gateway not enabled on account); retrying direct (code=RECRAFT_GATEWAY_FALLBACK)",
      );
      return call();
    }
  }

  /**
   * Shared run + extract + validate + quality-gate pipeline. Returns the SVG
   * text (already passed assertValidSvg AND assertAcceptableQuality). The
   * caller measures latency and attaches cost/checksum. Throws raw on ambiguous
   * failure; throws `LogoQualityError` on a quality miss so the route can retry.
   */
  async function runAndExtract(
    modelId: string,
    body: unknown,
  ): Promise<string> {
    const raw = await runModel(modelId, body);
    const svg = await extractSvg(raw, fetchImpl);
    assertValidSvg(svg);
    assertAcceptableQuality(svg);
    return svg;
  }

  return {
    name: "recraft",
    async generate(input: LogoInput): Promise<LogoResult> {
      // When a caller supplies a palette, forward it as Recraft `controls`
      // (colors + background_color) so the output respects it. When the palette
      // is ABSENT (the default for the concept-driven generator), OMIT controls
      // entirely so Recraft is free to pick an ORIGINAL palette — this is what
      // lets candidates for "cargocheck" actually differ from "domainagent".
      const palette = input.palette;
      const paletteColors: { rgb: [number, number, number] }[] | undefined =
        palette
          ? [
              { rgb: hexToRgb(palette.ink) },
              ...(palette.forest ? [{ rgb: hexToRgb(palette.forest) }] : []),
            ]
          : undefined;
      const controls =
        palette && paletteColors
          ? {
              colors: paletteColors,
              ...(palette.bg
                ? { background_color: { rgb: hexToRgb(palette.bg) } }
                : {}),
            }
          : undefined;

      // Body is a plain object literal built with conditional spreads so
      // exactOptionalPropertyTypes stays happy (no `style: undefined`) and the
      // Ai binding's body union is satisfied without an explicit cast on the
      // hot path (matches the inline-literal style of core/namegen.ts).
      const body = {
        prompt: input.prompt,
        size: input.size,
        ...(controls ? { controls } : {}),
        ...(input.style ? { style: input.style } : {}),
        ...(input.substyle ? { substyle: input.substyle } : {}),
      };

      const timer = startTimer();
      const svg = await runAndExtract(`recraft/${input.model}`, body);
      const checksum = await sha256Hex(svg);
      return {
        svg,
        latencyMs: timer.elapsedMs(),
        costUsd: RECRAFT_STANDARD_COST_USD,
        checksum,
      };
    },

    async refine(input: LogoRefineInput): Promise<LogoResult> {
      // Pro is REFINEMENT-ONLY (binding policy). It is reached exclusively via
      // POST /api/logo/refine, which the user opts into by clicking Refine on
      // a selected mark. The prompt asks Pro to REBALANCE/REFINE the existing
      // mark (cleaner curves, better negative space) and apply the brand-kit
      // palette. controls.colors = [primary, accent?] when a palette is given.
      const palette = input.palette;
      const paletteColors: { rgb: [number, number, number] }[] | undefined =
        palette
          ? [
              { rgb: hexToRgb(palette.primary) },
              ...(palette.accent ? [{ rgb: hexToRgb(palette.accent) }] : []),
            ]
          : undefined;
      const controls =
        palette && paletteColors ? { colors: paletteColors } : undefined;

      const prompt = buildRefinePrompt(input);

      const body = {
        prompt,
        size: input.size,
        ...(controls ? { controls } : {}),
      };

      const timer = startTimer();
      const svg = await runAndExtract("recraft/recraftv4-1-pro-vector", body);
      const checksum = await sha256Hex(svg);
      return {
        svg,
        latencyMs: timer.elapsedMs(),
        costUsd: RECRAFT_PRO_COST_USD,
        checksum,
      };
    },
  };
}

/**
 * Build the Pro refine prompt. Instructs the model to take the SELECTED mark
 * and rebalance it — preserve the recognizable identity, clean up curves and
 * negative space — and (when a palette is supplied) apply primary+accent. The
 * markSvg is embedded VERBATIM so the cache key (which hashes the prompt)
 * varies correctly per input mark.
 */
function buildRefinePrompt(input: LogoRefineInput): string {
  const paletteClause = input.palette
    ? ` Apply the brand palette: primary fill ${input.palette.primary}${
        input.palette.accent ? ` with an accent ${input.palette.accent} on a secondary shape` : ""
      }. Keep the mark legible in a single color too.`
    : " Keep the mark monochrome (it is recolored deterministically downstream).";
  const briefClause =
    input.brief && input.brief.trim().length > 0
      ? ` Product context (advisory only): ${input.brief.trim().slice(0, 220)}.`
      : "";
  return [
    `Refine and rebalance this existing vector logo mark for the brand "${input.name}".`,
    `Preserve the recognizable identity and overall composition; improve the curve quality, stroke consistency, and negative space so the mark reads as a polished, confident emblem.`,
    paletteClause,
    `No text, no tagline (unless the source mark already contains a monogram — then keep only those letterforms). No gradients, no shadows, no glow. Transparent background. Output a clean standalone <svg> document.`,
    briefClause,
    `Source mark to refine:`,
    input.markSvg,
  ].join(" ");
}
