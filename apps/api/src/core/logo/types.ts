/**
 * Logo adapter contract (binding: Notion "Logo Model Benchmark & Identity Spec
 * — Jul 19, 2026"; AGENTS.md §14; ADR-9).
 *
 * External image generation (Recraft via Workers AI) is reached ONLY through
 * this interface — never inline from a route. The dispatcher (./index.ts)
 * selects the implementation; the route calls `getLogoAdapter(env)` once per
 * request. This mirrors the availability (`core/availability`) + email
 * (`core/email`) anti-corruption-layer pattern that already governs every
 * other external source in this Worker.
 *
 * §14 fail-closed + paid-model rules (binding, non-negotiable):
 *   - The Recraft adapter MUST route through an authenticated AI Gateway when
 *     AI_GATEWAY_ID is set (so calls are observable + cached at the edge).
 *   - It MUST persist model/prompt/latency/cost/checksum for every call (the
 *     route does the logging; the adapter returns the structured result).
 *   - It MUST NOT auto-retry on an ambiguous network failure (the spec is
 *     explicit — surface the error and let the caller decide).
 *   - Cost is fixed at $0.08/image for the Standard models; the adapter does
 *     not look anything up.
 */

/** The Recraft Standard model ids the binding policy allows on this surface. */
export type LogoModelId = "recraftv4-1-vector" | "recraftv4-1-utility-vector";

/**
 * The Recraft Pro model id. Pro is REFINEMENT-ONLY (binding policy): it is
 * never routed for initial generation, only via POST /api/logo/refine after the
 * user has selected a mark and explicitly opted into a paid refine ($0.30).
 */
export type LogoProModelId = "recraftv4-1-pro-vector";

/**
 * Inputs to a single image-generation call.
 *
 * `palette` is OPTIONAL: when present, it is forwarded to Recraft as
 * `controls.colors` + `controls.background_color` so the output respects a
 * caller-chosen palette. When ABSENT, the adapter OMITS `controls` entirely
 * so Recraft picks an ORIGINAL palette itself — this is the default for the
 * concept-driven generator, which deliberately lets the model choose colors so
 * candidates for different names actually look different. `style`/`substyle`
 * vary lightly across per-model candidates.
 */
export interface LogoInput {
  /** Brand name (already validated 1..64 chars). */
  readonly name: string;
  /** The fully-built prompt text (see buildLogoConcepts in ./index.ts). */
  readonly prompt: string;
  /** Recraft model id. */
  readonly model: LogoModelId;
  /** Image size — currently only '1024x1024' is supported by the binding. */
  readonly size: "1024x1024";
  /** Optional caller-forced palette. When omitted, the model chooses colors. */
  readonly palette?: {
    readonly ink: string;
    readonly forest?: string;
    readonly bg?: string;
  };
  /** Optional style/substyle passthrough (used to diversify per-candidate). */
  readonly style?: string;
  readonly substyle?: string;
}

/**
 * Inputs to a single Pro REFINE call (POST /api/logo/refine). The user has
 * already selected a mark; Pro is asked to rebalance/refine THAT mark and
 * apply the chosen brand-kit palette. Pro is never used for initial generation.
 */
export interface LogoRefineInput {
  /** Brand name (already validated 1..64 chars). */
  readonly name: string;
  /** The selected candidate's raw SVG (the mark to refine). */
  readonly markSvg: string;
  /**
   * Brand-kit palette applied as Recraft `controls.colors` ([primary, accent?]).
   * When omitted, the mark is refined in its existing color.
   */
  readonly palette?: {
    readonly primary: string;
    readonly accent?: string;
  };
  /** Optional product brief (advisory context for the refine prompt). */
  readonly brief?: string;
  /** Image size — currently only '1024x1024' is supported by the binding. */
  readonly size: "1024x1024";
}

/**
 * Result of one image-generation call. The adapter does NOT log — it returns
 * the structured result so the route can emit the canonical metric + structured
 * console line for wrangler tail.
 */
export interface LogoResult {
  /** Raw SVG text. Already validated: parses as XML, contains an <svg>. */
  readonly svg: string;
  /** Wall-clock latency of the upstream call (ms), excluding cache lookup. */
  readonly latencyMs: number;
  /** Fixed price per image for the model that produced this result (binding). */
  readonly costUsd: number;
  /** sha256 hex of the SVG (dedupe + cache key fragment). */
  readonly checksum: string;
}

/**
 * Typed marker for a QUALITY-gate rejection (output parsed as SVG but is
 * obviously junk: <2 shape elements, or no concrete fill/stroke). The route
 * treats this DIFFERENTLY from network/timeout/auth errors: a quality failure
 * is worth a single retry (the model often re-rolls a usable mark), whereas an
 * ambiguous network failure is NOT retried (binding §14). Callers detect this
 * via `instanceof LogoQualityError` or the `kind === "quality"` discriminator.
 */
export class LogoQualityError extends Error {
  readonly kind = "quality" as const;
  constructor(message: string) {
    super(message);
    this.name = "LogoQualityError";
  }
}

/**
 * Anti-corruption layer. Implementations reach Recraft via `env.AI.run(...)`
 * ONLY — there is no direct HTTP path on this surface.
 */
export interface LogoAdapter {
  /** Identifier for logging / healthz. */
  readonly name: "recraft";
  /** Generate ONE image. Throws on ambiguous failure (no auto-retry — §14). */
  generate(input: LogoInput): Promise<LogoResult>;
  /**
   * REFINE an existing mark with the Pro model ($0.30; refinement-only binding).
   * Throws on ambiguous failure; throws `LogoQualityError` on a quality-gate
   * miss so the route can retry once. Reached ONLY via POST /api/logo/refine.
   */
  refine(input: LogoRefineInput): Promise<LogoResult>;
}
