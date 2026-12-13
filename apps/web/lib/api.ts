import {
  apiErrorSchema,
  rewriteIdeaResponseSchema,
  namespaceResponseSchema,
  deepcheckResponseSchema,
  suggestResponseSchema,
  logoResponseSchema,
  brandKitResponseSchema,
  checkResponseSchema,
  shortlistCreateResponseSchema,
  shortlistGetResponseSchema,
  type NamespaceSource,
  type NameResult,
  type RewriteIdeaResponse,
  type NamespaceResponse,
  type DeepcheckResponse,
  type SuggestResponse,
  type SearchMode,
  type LogoResponse,
  type LogoStyle,
  type BrandKitResponse,
  type PaletteAnchor,
  type CheckResponse,
  type ShortlistGetResponse,
} from "@domain-idea-agent/schemas";
import { readAccess } from "./access";
import { API_ORIGIN } from "./api-config";

// M2.6 — API origin comes from the deployment environment via Next.js'
// NEXT_PUBLIC_* channel (inlined at build time). api-config defaults next dev
// to localhost:8787 and production to relative URLs. Deployed web builds set
// the separate API Worker's origin explicitly; never bake a local bypass
// into a production bundle.

/** Join the API origin (trailing slashes stripped) with a `/`-prefixed path. */
function apiUrl(path: string): string {
  if (!API_ORIGIN) return path;
  return `${API_ORIGIN.replace(/\/+$/, "")}${path.startsWith("/") ? path : `/${path}`}`;
}

// §8b opt-in registries beyond the default 4. Used for on-demand "deep check" on a row.
export const ALL_NAMESPACE_SOURCES: NamespaceSource[] = [
  "github", "npm", "pypi", "docker",
  "crates", "huggingface", "homebrew", "gitlab", "rubygems", "nuget", "jsr", "bluesky",
];

/**
 * Classified API error (M2.6). Wraps the §4 `{ error: { code, message } }`
 * envelope and preserves the HTTP status so the page state machine (Phase 3)
 * can branch on 429 (rate limit) vs 4xx (client error) vs 5xx (provider
 * outage) without re-parsing the body. Message is safe to render directly.
 */
export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message || `HTTP ${status}`);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
  }
}

/**
 * Read the §4 error envelope from a non-2xx response. Degrades gracefully on
 * non-JSON bodies (proxy text, HTML 5xx page) so the UI always gets a status
 * to branch on without leaking upstream noise. Never throws.
 */
async function readApiError(res: Response): Promise<ApiError> {
  const fallbackCode = res.status >= 500 ? "internal_error" : "bad_request";
  const text = await res.text().catch(() => "");
  if (!text) return new ApiError(res.status, fallbackCode, `HTTP ${res.status}`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return new ApiError(res.status, fallbackCode, `HTTP ${res.status}`);
  }
  const envelope = apiErrorSchema.safeParse(parsed);
  if (envelope.success) {
    return new ApiError(
      res.status,
      envelope.data.error.code || fallbackCode,
      envelope.data.error.message || `HTTP ${res.status}`,
    );
  }
  return new ApiError(res.status, fallbackCode, `HTTP ${res.status}`);
}

/**
 * Structural parser type — accepts any object with a `safeParse(unknown)` method
 * (the shared Zod schemas from `@domain-idea-agent/schemas`). Using a structural
 * type here keeps `zod` out of the web package's direct deps (§14 minimal-deps
 * guardrail) while still validating every response against the single contract.
 */
interface SafeParseable<T> {
  safeParse(
    input: unknown,
  ): { success: true; data: T } | { success: false; error: unknown };
}

/**
 * Validate a 2xx JSON body against a shared schema. On shape mismatch throws
 * ApiError(502, "bad_response") — the deployed API always returns the
 * contracted shape, so a mismatch means either an unsafe upstream or a
 * version skew. Refuse to render untrusted data rather than fabricate rows.
 */
async function parseJsonBody<T>(res: Response, schema: SafeParseable<T>): Promise<T> {
  const body = await res.json().catch(() => null);
  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    throw new ApiError(502, "bad_response", "Server returned an unrecognized response.");
  }
  return parsed.data;
}

export async function rewriteIdea(idea: string): Promise<RewriteIdeaResponse> {
  const res = await apiFetch("/api/rewrite", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ idea }),
  });
  if (!res.ok) throw await readApiError(res);
  return parseJsonBody(res, rewriteIdeaResponseSchema);
}

/** On-demand deep namespace check for a single name (all sources). */
export async function checkNamespace(
  name: string,
  sources: NamespaceSource[],
): Promise<NamespaceResponse> {
  const res = await fetch(apiUrl("/api/namespace"), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name, sources }),
  });
  if (!res.ok) throw await readApiError(res);
  return parseJsonBody(res, namespaceResponseSchema);
}

/**
 * Check live domain availability for a list of fully-qualified domain names
 * (e.g. ["example.com","example.dev"]). Wraps POST /api/check. Returns one
 * AvailabilityResult per requested name; same ordering is NOT guaranteed, so
 * callers index results by `domain`. Used by the brand studio's compact
 * availability strip — never blocks the logo/kit flow (the strip loads lazily
 * and degrades to "unavailable right now" on any failure, §14 fail-closed).
 */
export async function checkAvailability(names: string[]): Promise<CheckResponse> {
  const res = await fetch(apiUrl("/api/check"), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ names }),
  });
  if (!res.ok) throw await readApiError(res);
  return parseJsonBody(res, checkResponseSchema);
}

/** §8b v2 on-demand deep web check (Brave SERP) for a single name. */
export async function deepcheckName(name: string): Promise<DeepcheckResponse> {
  const res = await fetch(apiUrl("/api/deepcheck"), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name }),
  });
  if (!res.ok) throw await readApiError(res);
  return parseJsonBody(res, deepcheckResponseSchema);
}

// ---- Brand kit / logo generation (binding: Notion "Logo Identity Spec — Jul
// 19, 2026"; docs/branding.md; ADR-9 §14) ----
// Initial logo generation is free within a shared daily budget (403 only when
// the operator pauses free logos; 429 FREE_BUDGET_EXHAUSTED when the day's
// shared budget is used up; 429 FREE_DAILY_LIMIT_REACHED when THIS caller's
// own fair-share — half the shared budget, per IP/key — is used up; both
// reset at 00:00 UTC); refinement stays Pro-only. The brand-kit endpoint is NOT Pro-gated (cheap LLM call, like /api/suggest) but
// IS rate-limited (429 on overflow). Both responses are validated against the
// shared contract — a shape mismatch throws ApiError(502, "bad_response") so
// the panel never renders untrusted data.

/**
 * Generate logo candidates for a name. Uses the server's default routing
 * (both Standard Recraft models, 2 candidates each = 4 candidates max) when
 * the caller omits the optional knobs. A 403 means free logos are paused; a
 * 429 FREE_BUDGET_EXHAUSTED means the shared daily budget is used up, and a
 * 429 FREE_DAILY_LIMIT_REACHED means this caller's own fair-share is (both
 * reset at 00:00 UTC).
 *
 * Phase 2 progressive rendering knobs:
 *   - `concept`: when set (a 0-based index OR a direction label), the server
 *     generates ONLY that one direction -> exactly 1 candidate. The panel fires
 *     one request per concept index IN PARALLEL so cards resolve one-by-one
 *     (~14s wall instead of N×14s).
 *   - `style`: aesthetic hint (minimal/playful/techy/editorial) threaded into
 *     every concept prompt. Color-free; logos stay monochrome.
 *   - `concepts`: number of distinct directions (1..6). Bounds the count
 *     selector in the panel (3/4/6).
 */
export async function generateLogo(input: {
  name: string;
  brief?: string;
  palette?: { ink?: string; forest?: string; bg?: string };
  models?: ReadonlyArray<"recraftv4-1-vector" | "recraftv4-1-utility-vector">;
  perModel?: number;
  style?: LogoStyle;
  concepts?: number;
  concept?: number | string;
}): Promise<LogoResponse> {
  const res = await fetch(apiUrl("/api/logo"), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      name: input.name,
      ...(input.brief ? { brief: input.brief } : {}),
      ...(input.palette ? { palette: input.palette } : {}),
      ...(input.models ? { models: [...input.models] } : {}),
      ...(input.perModel ? { perModel: input.perModel } : {}),
      ...(input.style ? { style: input.style } : {}),
      ...(input.concepts ? { concepts: input.concepts } : {}),
      ...(input.concept !== undefined ? { concept: input.concept } : {}),
    }),
  });
  if (!res.ok) throw await readApiError(res);
  return parseJsonBody(res, logoResponseSchema);
}

/**
 * Refine a SELECTED mark with the Pro Recraft model ($0.30, opt-in). The user
 * triggers this explicitly by clicking "Refine mark" after selecting a
 * candidate. `palette` is the brand-kit palette (primary + optional accent)
 * applied as Recraft controls.colors; when omitted, the mark is refined
 * monochrome (color is applied deterministically downstream). Pro-gated; a 503
 * means the model could not refine the mark (fail-closed, §14).
 */
export async function refineLogo(input: {
  name: string;
  markSvg: string;
  palette?: { primary: string; accent?: string };
  brief?: string;
}): Promise<LogoResponse> {
  const res = await fetch(apiUrl("/api/logo/refine"), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      name: input.name,
      markSvg: input.markSvg,
      ...(input.palette ? { palette: input.palette } : {}),
      ...(input.brief ? { brief: input.brief } : {}),
    }),
  });
  if (!res.ok) throw await readApiError(res);
  return parseJsonBody(res, logoResponseSchema);
}

/**
 * Derive a TAILORED brand kit (palette / typography / voice / tagline) for a
 * name + idea, with optional deterministic SVG exports derived from a selected
 * mark. NOT Pro-gated; IS rate-limited. A 503 means the LLM is unavailable
 * (fail-closed, §14) — there is no generic-kit fallback.
 *
 * `refreshNonce` busts the per-(name|idea|anchor) LLM cache so the
 * "regenerate kit" action actually re-rolls the model. The nonce is threaded
 * into the idea text rather than a query param because the server's KV key is
 * computed from the request body, so only a body change re-hashes the key.
 */
export async function deriveBrandKit(input: {
  name: string;
  idea?: string;
  markSvg?: string;
  paletteAnchor?: PaletteAnchor;
  refreshNonce?: number;
}): Promise<BrandKitResponse> {
  // Append a refresh marker to the idea whenever the user requested a
  // regenerate — INCLUDING when `idea` is empty. A name-only search
  // (useDomainStore() defaults idea to '') opens the panel with idea='', and
  // the previous guard (`&& input.idea`) silently dropped the nonce in that
  // case, so the request body — and therefore the server's KV cache key
  // (name|idea|anchor) — was byte-identical on every regenerate click: the
  // identical cached kit came back forever while the panel labelled them
  // "Variation 2 / 3 / 4". Sending the marker alone re-hashes the cache key
  // AND nudges the LLM toward a different direction, so a regenerate with no
  // idea still re-rolls the model rather than replaying the cached kit.
  const ideaWithNonce =
    input.refreshNonce && input.refreshNonce > 0
      ? `${input.idea ? input.idea + " " : ""}— explore variation ${input.refreshNonce}`
      : input.idea;
  const res = await fetch(apiUrl("/api/brand-kit"), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      name: input.name,
      ...(ideaWithNonce ? { idea: ideaWithNonce } : {}),
      ...(input.markSvg ? { markSvg: input.markSvg } : {}),
      ...(input.paletteAnchor ? { paletteAnchor: input.paletteAnchor } : {}),
    }),
  });
  if (!res.ok) throw await readApiError(res);
  return parseJsonBody(res, brandKitResponseSchema);
}

// ---- P4 shareable shortlists ----------------------------------------------

/** Create a shareable shortlist snapshot; resolves with the capability id. */
export async function createShortlistShare(input: {
  idea?: string;
  results: NameResult[];
}): Promise<{ id: string }> {
  const res = await fetch(apiUrl("/api/shortlist"), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      ...(input.idea ? { idea: input.idea } : {}),
      results: input.results,
    }),
  });
  if (!res.ok) throw await readApiError(res);
  return parseJsonBody(res, shortlistCreateResponseSchema);
}

/** Fetch a shared shortlist snapshot by id (capability URL read). */
export async function fetchShortlist(
  id: string,
): Promise<ShortlistGetResponse> {
  const res = await fetch(apiUrl(`/api/shortlist/${encodeURIComponent(id)}`));
  if (!res.ok) throw await readApiError(res);
  return parseJsonBody(res, shortlistGetResponseSchema);
}

// ---- P5 email-verified access tier -----------------------------------------

/** Request a 6-digit verification code. 204 even when the email is unknown. */
export async function requestAccessCode(email: string): Promise<void> {
  const res = await fetch(apiUrl("/api/access/request"), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email }),
  });
  if (!res.ok) throw await readApiError(res);
}

/**
 * P6 — mint a self-serve FREE API key (requires the email-verified access
 * token). The raw `sk_live_…` key is returned exactly ONCE; rotation is
 * manual. A 409 means the account already has a key.
 */
export async function mintApiKey(): Promise<{
  apiKey: string;
  keyPrefix: string;
  email: string;
  tier: string;
}> {
  const res = await apiFetch("/api/access/key", { method: "POST" });
  if (!res.ok) throw await readApiError(res);
  const body = (await res.json().catch(() => null)) as {
    apiKey?: unknown;
    keyPrefix?: unknown;
    email?: unknown;
    tier?: unknown;
  } | null;
  if (
    typeof body?.apiKey === "string" &&
    typeof body.keyPrefix === "string" &&
    typeof body.email === "string"
  ) {
    return {
      apiKey: body.apiKey,
      keyPrefix: body.keyPrefix,
      email: body.email,
      tier: typeof body.tier === "string" ? body.tier : "free",
    };
  }
  throw new ApiError(502, "bad_response", "Server returned an unrecognized response.");
}

/** Absolute MCP endpoint URL (the API worker serves /mcp, not the web worker). */
export function mcpEndpointUrl(): string {
  const origin = API_ORIGIN || (typeof window === "undefined" ? "" : window.location.origin);
  return `${origin.replace(/\/+$/, "")}/mcp`;
}

/** Exchange a code for a stateless access token (30 d). */export async function verifyAccessCode(
  email: string,
  code: string,
): Promise<{ email: string; accessToken: string }> {
  const res = await fetch(apiUrl("/api/access/verify"), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email, code }),
  });
  if (!res.ok) throw await readApiError(res);
  // Minimal structural validation (zod stays out of the web deps; the response
  // has exactly two string fields).
  const body = (await res.json().catch(() => null)) as {
    email?: unknown;
    accessToken?: unknown;
  } | null;
  if (
    typeof body?.email === "string" &&
    typeof body.accessToken === "string" &&
    body.accessToken.length > 0
  ) {
    return { email: body.email, accessToken: body.accessToken };
  }
  throw new ApiError(502, "bad_response", "Server returned an unrecognized response.");
}

// Re-export the shared contract types so callers import from one place. The
// duplicate local SuggestResponse interface is gone — the shared Zod schema
// (M1.9 cap-truth + M2.1 mode/budget/findMore) is the single source of truth.
export type {
  NameResult,
  TldOption,
  Crowding,
  SuggestResponse,
  SearchMode,
  LogoResponse,
  LogoCandidate,
  LogoBudget,
  LogoStyle,
  BrandKitResponse,
  BrandKit,
  BrandColor,
  BrandTypography,
  BrandMessaging,
  BrandKitAssets,
  BrandKitUsage,
  BrandPaletteOption,
  PaletteAnchor,
  CheckResponse,
  AvailabilityResult,
} from "@domain-idea-agent/schemas";

export async function suggestDomains(input: {
  idea: string;
  tlds: string[];
  count: number;
  turnstileToken: string;
  // Canonical mode (M2.1). The server normalizes legacy `ownableOnly` + this
  // field into one canonical mode; `searchMode` wins when both are sent.
  searchMode: SearchMode;
  // M2.7 — language hint threaded into constraints (defaults to "en").
  language?: string;
  // M2.11 — explore-mode depth control. Omitted when 0/undefined so the server
  // falls back to its pool-based formula (back-compat). Ignored by the server
  // in professional mode.
  endingsPerName?: number;
}): Promise<SuggestResponse> {
  const constraints = buildSuggestConstraints(input);
  const res = await apiFetch("/api/suggest", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      idea: input.idea,
      constraints,
      // The optional schema rejects an empty string; local dev omits it.
      turnstileToken: input.turnstileToken || undefined,
    }),
  });
  if (!res.ok) throw await readApiError(res);
  return parseJsonBody(res, suggestResponseSchema);
}

type SuggestRequestInput = Parameters<typeof suggestDomains>[0];

/** P5 — auth-savvy fetch: attaches the email-verified access token when stored. */
async function apiFetch(path: string, init: RequestInit): Promise<Response> {
  const headers = new Headers(init.headers);
  if (!headers.has("content-type") && init.body) {
    headers.set("content-type", "application/json");
  }
  const access = readAccess();
  if (access) headers.set("x-access-token", access.accessToken);
  return fetch(apiUrl(path), { ...init, headers });
}

function buildSuggestConstraints(input: SuggestRequestInput): Record<string, unknown> {
  const constraints: Record<string, unknown> = {
    tlds: input.tlds,
    count: input.count,
    language: input.language ?? "en",
    // Canonical field first; the legacy boolean is mirrored for rolling
    // backend compat (older API builds only understand `ownableOnly`).
    searchMode: input.searchMode,
    ownableOnly: input.searchMode === "professional",
  };
  // Only thread the explicit value when it is a positive int — `0` is the
  // store sentinel for "Auto" and must NOT be sent (server treats absence as
  // the legacy formula).
  if (typeof input.endingsPerName === "number" && input.endingsPerName > 0) {
    constraints.endingsPerName = input.endingsPerName;
  }
  return constraints;
}

// ---- P2 progressive stream (NDJSON) ---------------------------------------

/**
 * Server-sent pipeline events (mirrors core/pipeline/events.ts on the API).
 * Typed loosely here on purpose: intermediate events are PROGRESS SIGNALS
 * only — nothing from them renders unvalidated (provisional rows render as
 * plain cards and are always replaced by the schema-validated final
 * SuggestResponse below).
 */
export type SuggestStreamEvent =
  | {
      type: "meta";
      searchId: string;
      mode: SearchMode;
      requestedTlds: string[];
      checkedTlds: string[];
      requestedTldCount: number;
      checkedTldCount: number;
      capHit: boolean;
    }
  | { type: "status"; stage: string; round: number }
  | { type: "rows"; stage: string; rows: NameResult[] }
  | { type: "results"; results: NameResult[] }
  | { type: "rejected"; rows: NameResult[] }
  | {
      type: "summary";
      professionalSummary?: string;
      budget?: SuggestResponse["budget"];
      findMore?: SuggestResponse["findMore"];
    }
  | { type: "done"; outcome: string }
  | { type: "error"; code: string; message: string; status: number };

export type SuggestStage =
  | "generating"
  | "checking"
  | "researching"
  | "screening"
  | "shaping";

/**
 * POST /api/suggest/stream and invoke `onEvent` per line as stages land.
 * Resolves with the FULL SuggestResponse folded from the final events and
 * validated against the shared schema — the authoritative data path is
 * identical to the non-streaming endpoint. Falls back transparently to the
 * JSON endpoint when the deployed API predates the stream route (404/405) so
 * web/API deploys can ship independently.
 */
export async function streamSuggestDomains(
  input: SuggestRequestInput,
  onEvent: (event: SuggestStreamEvent) => void,
): Promise<SuggestResponse> {
  let res: Response;
  try {
    res = await apiFetch("/api/suggest/stream", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        idea: input.idea,
        constraints: buildSuggestConstraints(input),
        turnstileToken: input.turnstileToken || undefined,
      }),
    });
  } catch {
    return suggestDomains(input);
  }
  // Older API build without the stream route (or a disallowed method).
  if (res.status === 404 || res.status === 405) {
    return suggestDomains(input);
  }
  if (!res.ok) throw await readApiError(res);
  if (!res.body) {
    return suggestDomains(input);
  }

  // Accumulate the authoritative events, replaying progress via onEvent.
  const state = {
    results: [] as NameResult[],
    rejected: [] as NameResult[],
    meta: null as Extract<SuggestStreamEvent, { type: "meta" }> | null,
    summary: null as Extract<SuggestStreamEvent, { type: "summary" }> | null,
  };

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  // Holder object instead of a bare `let` — the assignment happens inside the
  // handleLine closure, so TS narrowing can't track it otherwise.
  const streamErrorRef: { current: { code: string; message: string; status: number } | null } = {
    current: null,
  };

  const handleLine = (line: string) => {
    if (!line) return;
    let event: SuggestStreamEvent;
    try {
      event = JSON.parse(line) as SuggestStreamEvent;
    } catch {
      throw new ApiError(502, "bad_response", "Server returned an unrecognized response.");
    }
    onEvent(event);
    switch (event.type) {
      case "meta":
        state.meta = event;
        break;
      case "results":
        state.results = event.results;
        break;
      case "rejected":
        state.rejected = event.rows;
        break;
      case "summary":
        state.summary = event;
        break;
      case "error":
        streamErrorRef.current = { code: event.code, message: event.message, status: event.status };
        break;
      case "done":
      case "status":
      case "rows":
      default:
        break;
    }
  };

  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let newlineIndex: number;
    while ((newlineIndex = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, newlineIndex).trim();
      buffer = buffer.slice(newlineIndex + 1);
      handleLine(line);
    }
  }
  if (buffer.trim()) handleLine(buffer.trim());

  if (streamErrorRef.current) {
    throw new ApiError(
      streamErrorRef.current.status,
      streamErrorRef.current.code,
      streamErrorRef.current.message,
    );
  }

  // Fold + validate against the shared contract before handing data to the UI.
  if (!state.meta) {
    throw new ApiError(502, "bad_response", "Server returned an unrecognized response.");
  }
  const folded = {
    results: state.results,
    ...(state.rejected.length > 0 ? { webRejected: state.rejected } : {}),
    requestedTlds: state.meta.requestedTlds,
    checkedTlds: state.meta.checkedTlds,
    requestedTldCount: state.meta.requestedTldCount,
    checkedTldCount: state.meta.checkedTldCount,
    capHit: state.meta.capHit,
    searchId: state.meta.searchId,
    mode: state.meta.mode,
    ...(state.summary?.professionalSummary
      ? { professionalSummary: state.summary.professionalSummary }
      : {}),
    ...(state.summary?.budget ? { budget: state.summary.budget } : {}),
    ...(state.summary?.findMore ? { findMore: state.summary.findMore } : {}),
  };
  const parsed = suggestResponseSchema.safeParse(folded);
  if (!parsed.success) {
    throw new ApiError(502, "bad_response", "Server returned an unrecognized response.");
  }
  return parsed.data;
}
