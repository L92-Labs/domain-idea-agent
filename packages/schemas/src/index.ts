import { z } from "zod";

// TLD definitions + tiers (single source of truth for api + web).
export * from "./tlds";

/**
 * Shared API contract — single source of truth for request/response shapes.
 * Consumed by `apps/api` (Hono, validation) and `apps/web` (Next, typesafe fetch).
 * M4 generates the API reference from these.
 */

// ADR-4: availability provider selection.
export const availabilityProviderSchema = z.enum(["registrar", "rdap", "hybrid"]);
export type AvailabilityProvider = z.infer<typeof availabilityProviderSchema>;

export const availabilitySourceSchema = z.enum(["registrar", "rdap", "whois"]);
export type AvailabilitySource = z.infer<typeof availabilitySourceSchema>;

// §4 error envelope (every non-2xx returns this shape).
export const apiErrorSchema = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
  }),
});
export type ApiError = z.infer<typeof apiErrorSchema>;

// §4 GET /healthz
export const healthSchema = z.object({
  ok: z.literal(true),
  provider: availabilityProviderSchema,
});
export type Health = z.infer<typeof healthSchema>;

// §7 — result of an availability check for a single domain.
// available: null means "unknown" (e.g. TLD has no RDAP server) — never guess.
export const availabilityResultSchema = z.object({
  domain: z.string(),
  available: z.boolean().nullable(),
  priceUsd: z.number().nullable(),
  checkedAt: z.string(), // ISO timestamp
  // Optional for backward compatibility with KV entries written before hybrid checks.
  source: availabilitySourceSchema.optional(),
  // Machine-readable explanation when available is null/false (for example,
  // no_rdap_server or extension_not_supported_via_api).
  reason: z.string().nullable().optional(),
  // P3 — drop-date intel: registry-reported expiration (ISO date) for TAKEN
  // domains, parsed from the RDAP `events` array. Absent for available
  // domains and any source that cannot see expiry. Informational only —
  // never gates availability logic.
  expiresAt: z.string().nullable().optional(),
});
export type AvailabilityResult = z.infer<typeof availabilityResultSchema>;

// §4 POST /api/check
export const checkRequestSchema = z.object({
  names: z.array(z.string().min(1)).min(1).max(100),
});
export type CheckRequest = z.infer<typeof checkRequestSchema>;

export const checkResponseSchema = z.object({
  results: z.array(availabilityResultSchema),
});
export type CheckResponse = z.infer<typeof checkResponseSchema>;

// §4 POST /api/suggest
// M2.1 — explicit search mode. Replaces the legacy `ownableOnly` boolean.
//   explore      = broad generation, free signals only, ZERO Brave/AI web review
//                  (ADR-9). This is the default.
//   professional = bounded wider-web screen: per-name best-fit TLD, namespace +
//                  entity + history probes, then Brave + AI review up to the
//                  ADR-9 caps (≤30 each per request), with an at-most-two-round
//                  refinement loop (M2.2).
//
// ROLLING DEPLOYMENT (binding): `searchMode` is the canonical field. The legacy
// `ownableOnly` boolean is STILL ACCEPTED to keep older web/MCP clients working
// while they upgrade — the server normalizes both into a single canonical mode
// (see apps/api `normalizeSearchMode`). When both are supplied, `searchMode`
// wins. The legacy field is kept optional (no default) so its absence is
// distinguishable from an explicit `false`; the server treats absence as
// "explore". Once every client has moved to `searchMode`, `ownableOnly` will be
// removed in a follow-up.
export const searchModeSchema = z.enum(["explore", "professional"]);
export type SearchMode = z.infer<typeof searchModeSchema>;

export const constraintsSchema = z.object({
  tlds: z.array(z.string().min(1)).optional(),
  maxLength: z.number().int().min(3).max(20).default(15),
  language: z.string().min(2).max(8).default("en"),
  allowHyphens: z.boolean().default(false),
  count: z.number().int().min(1).max(50).default(20),
  // Issue #7 — optional creative-direction steering (one short phrase, advisory).
  // Folded into the name-gen prompt as a theme/tone hint; facts of the idea
  // always dominate. Cache key includes it (different direction => new pool).
  direction: z.string().trim().min(1).max(300).optional(),
  // Canonical mode field (M2.1). See searchModeSchema above for the rolling-
  // deployment contract with the legacy `ownableOnly` below.
  searchMode: searchModeSchema.optional(),
  // LEGACY (M2.1): kept for rolling-deployment compat. `true` <=> professional,
  // `false`/absent <=> explore. Prefer `searchMode` in new clients.
  ownableOnly: z.boolean().optional(),
  // Explore-mode depth control (M2.11): when set, the server uses exactly this
  // many endings PER name (capped at the requested TLD set size) and caps the
  // probed-name count at floor(MAX_CHECKS / endingsPerName) so the shared
  // 100-check budget is never exceeded. Unset (undefined) => the legacy
  // pool-based formula (perName = floor(100 / candidateCount)), preserving
  // back-compat. IGNORED in professional mode (which always uses perName=1).
  endingsPerName: z.number().int().min(1).max(12).optional(),
});

export const suggestRequestSchema = z.object({
  idea: z.string().trim().min(10).max(500),
  constraints: constraintsSchema.default({}),
  // Optional in the shared transport schema because authenticated M3 callers skip it;
  // the anonymous HTTP route enforces it server-side today.
  turnstileToken: z.string().min(1).optional(),
});
export type SuggestRequest = z.infer<typeof suggestRequestSchema>;

export const scoreBreakdownSchema = z.record(z.string(), z.number());
export type ScoreBreakdown = z.infer<typeof scoreBreakdownSchema>;

// ---- §8b enrichment (defined before NameResult, which references it) ----
export const availSchema = z.enum(["available", "taken", "unknown"]);
export type Avail = z.infer<typeof availSchema>;

export const namespaceSourceSchema = z.enum([
  "github", "npm", "pypi", "crates", "docker",
  "gitlab", "rubygems", "nuget", "jsr", "homebrew", "huggingface", "bluesky",
]);
export type NamespaceSource = z.infer<typeof namespaceSourceSchema>;

// M1.5: per-probe success state so a reader can tell "really absent" (probe ran
// and returned a definitive answer) from "probe failed" (its boolean flag may be
// a false negative). 'ok' = definitive answer; 'fail' = errored/timed out.
// Absent on entries cached before this field shipped — readers that don't inspect
// it treat absence as "no per-probe detail". Never feeds the base score; the
// all-probes-failed case still yields liability "unknown" via the orchestrator.
export const probeStatusSchema = z.enum(["ok", "fail"]);
export type ProbeStatus = z.infer<typeof probeStatusSchema>;

export const historyProbesSchema = z.object({
  wayback: probeStatusSchema,
  crt: probeStatusSchema,
  dns: probeStatusSchema,
});
export type HistoryProbes = z.infer<typeof historyProbesSchema>;

export const enrichmentHistorySchema = z.object({
  hadWaybackSnapshots: z.boolean(),
  firstSeenYear: z.number().int().nullable(),
  hadTlsCert: z.boolean(),
  resolvesNow: z.boolean(),
  hasMx: z.boolean(),
  // Optional for backward compatibility with KV entries written before M1.5.
  probes: historyProbesSchema.optional(),
});
export type EnrichmentHistory = z.infer<typeof enrichmentHistorySchema>;

export const enrichmentSchema = z.object({
  namespaces: z.record(namespaceSourceSchema, availSchema),
  history: enrichmentHistorySchema,
  collision: z.enum(["likely", "unlikely", "unknown"]),
  liability: z.enum(["clean", "prior_use", "unknown"]),
  // M2.4 — collision split. The combined `collision` field above stays the
  // documented rollup badge (kept verbatim for backward compatibility with
  // every client and cached KV entry). The two fields below decompose it into
  // the two INDEPENDENT signals it was always derived from:
  //   collisionExact  — same name registered on a builder-namespace registry
  //                     (github/npm/pypi/docker/...). Drives the crowding badge.
  //   collisionEntity — Wikidata entity match PLUS professional-mode wider-web
  //                     footprint (Brave + AI review). When the wider-web review
  //                     did not run (Explore mode, or budget exhausted), this
  //                     reflects Wikidata only.
  // Both optional: absent on rows written before M2.4. The rollup `collision`
  // is still populated and is the recommended field for legacy clients.
  collisionExact: z.enum(["likely", "unlikely", "unknown"]).optional(),
  collisionEntity: z.enum(["likely", "unlikely", "unknown"]).optional(),
});
export type Enrichment = z.infer<typeof enrichmentSchema>;

// Wider-web footprint used both by the professional-ready suggest pipeline and
// the single-name /api/deepcheck route.
export const webResultSchema = z.object({
  title: z.string(),
  // Rendered as <a href> → constrain to safe web protocols (XSS guard against javascript:/data:).
  url: z
    .string()
    .url()
      .refine((u) => /^https?:\/\//i.test(u), "URL must be http(s)"),
  description: z.string(),
  // Added by the adapter so clients can explain why a result matters.
  host: z.string().optional(),
  nameMatch: z.boolean().optional(),
  relevance: z.enum(["direct", "related", "incidental"]).optional(),
  relevanceReason: z.string().optional(),
});
export type WebResult = z.infer<typeof webResultSchema>;

export const webFootprintLevelSchema = z.enum(["clear", "light", "moderate", "strong"]);
export type WebFootprintLevel = z.infer<typeof webFootprintLevelSchema>;

export const webFootprintAnalysisSchema = z.object({
  level: webFootprintLevelSchema,
  exactMatchCount: z.number().int().min(0),
  distinctHostCount: z.number().int().min(0),
  summary: z.string().optional(),
  findings: z.array(z.string()).max(3).optional(),
  source: z.enum(["ai", "heuristic"]).optional(),
});
export type WebFootprintAnalysis = z.infer<typeof webFootprintAnalysisSchema>;

export const webSearchSchema = z.object({
  resultCount: z.number().int(),
  results: z.array(webResultSchema),
  // Optional so the web client remains compatible during a rolling API deployment.
  analysis: webFootprintAnalysisSchema.optional(),
});
export type WebSearch = z.infer<typeof webSearchSchema>;

// One TLD option under a name row. `available: null` = unknown (provider inconclusive).
export const tldOptionSchema = z.object({
  tld: z.string(),
  domain: z.string(),
  available: z.boolean().nullable(),
  priceUsd: z.number().nullable(),
  tier: z.number().int().min(1).max(3),
  // Per-TLD score (0–100): tier base + idea-fit bonus. Ranks endings within the row.
  score: z.number().min(0).max(100),
  // True when the ending semantically matches the idea (e.g. .ai for an AI product).
  ideaFit: z.boolean().optional(),
  // User-facing copy: what this ending signals ("made for developer tools", …).
  meaning: z.string().optional(),
  registerUrl: z.string().nullable(),
  // Hybrid-provider provenance: which source answered and, when available is
  // null/false, a machine-readable reason (e.g. no_rdap_server).
  availabilitySource: availabilitySourceSchema.optional(),
  availabilityReason: z.string().nullable().optional(),
  // P3 — registry expiry for TAKEN endings (drop-date intel). Surfaced on the
  // taken pill so a user can judge "wait for the drop" vs "move on"; also
  // seeds the watchlist row when a user watches the domain.
  expiresAt: z.string().nullable().optional(),
  // R1 — account-neutral "register at" links for AVAILABLE endings only.
  // Public registrar search pages keyed by the domain alone (no owner
  // account, no affiliate code — the Jul 19 amendment's actual concern).
  // Absent on taken/unknown endings and when the domain is not free.
  registerLinks: z
    .array(
      z.object({
        registrar: z.string(),
        url: z.string().url(),
      }),
    )
    .max(4)
    .optional(),
});
export type TldOption = z.infer<typeof tldOptionSchema>;

// Crowding = how contested the bare name already is across registries/entities.
// Derived from the per-name pre-research (namespaces + collision). Used as a
// ranking adjustment and badge; the base score stays pure (§8b amendment Jul 18).
export const crowdingSchema = z.enum(["low", "medium", "high", "unknown"]);
export type Crowding = z.infer<typeof crowdingSchema>;

// ---- Advisory signals (M1.4 item 3) — NEVER feed the base score (§8b) ----
// Deterministic NATO-phonetic / radio-test ambiguity and typo/stutter risk.
// Pure functions of the bare name; surfaced as a badge only.
export const signalLevelSchema = z.enum(["none", "low", "high"]);
export type SignalLevel = z.infer<typeof signalLevelSchema>;

export const nameSignalsSchema = z.object({
  radioAmbiguity: signalLevelSchema,
  typoRisk: signalLevelSchema,
  // T6 — proximity to a curated corpus of well-known marks (advisory only,
  // never feeds the base score). Absent when "none" (rows generated before
  // T6 also lack it — optional for backward compatibility).
  tmProximity: z
    .object({
      level: z.enum(["none", "low", "high"]),
      match: z.string().optional(),
    })
    .optional(),
});
export type NameSignals = z.infer<typeof nameSignalsSchema>;

// Cross-language collision flag (M1.4 item 4) from the single existing Kimi
// name-gen call (no extra model call). Advisory; never feeds the base score.
export const crossLanguageCollisionSchema = z.enum(["none", "possible", "likely"]);
export type CrossLanguageCollision = z.infer<typeof crossLanguageCollisionSchema>;

// M2.3 — deterministic advisory verdict. Derived from existing signals only
// (availability, crowding, namespaces, history/liability, web footprint,
// radio/typo, cross-language collision). Pure function of inputs — no LLM call.
//
//   strong-candidate — every signal is green; the name is ready to register.
//   usable           — minor concerns (medium crowding, light web overlap, low
//                      advisory signals) that a human should still review.
//   needs-caution    — at least one material concern (high crowding, moderate+
//                      wider-web overlap, prior_use history, high signals, or
//                      likely cross-language collision).
//
// Verdict is ADVISORY ONLY (binding, M2.3): it MUST NOT change the published
// base score. The 35/25/20/10/10 split stays pure; verdict is a derived badge.
export const verdictSchema = z.enum([
  "strong-candidate",
  "usable",
  "needs-caution",
]);
export type Verdict = z.infer<typeof verdictSchema>;

// §4 amendment (Jul 18): one result row per unique NAME, TLDs nested and ranked
// (available first, then tier). Replaces the flat name×TLD DomainResult rows.
export const nameResultSchema = z.object({
  name: z.string(),
  score: z.number().min(0).max(100), // pure, TLD-independent name score
  scoreBreakdown: scoreBreakdownSchema,
  crowding: crowdingSchema,
  tlds: z.array(tldOptionSchema), // ranked best-first
  // §8b: namespaces/collision populated for every researched name; history and
  // liability only probed for the top rows. Never feeds the base score.
  enrichment: enrichmentSchema.nullable().optional(),
  // Precomputed in professional-ready mode so wider-web filtering and the
  // expanded research panel use the same verdict without another paid request.
  web: webSearchSchema.optional(),
  // Advisory deterministic signals (M1.4 item 3). Computed for every survivor
  // of the hard filter; never feeds the base score (§8b). Optional for backward
  // compatibility with rows written before this field was added.
  signals: nameSignalsSchema.optional(),
  // Cross-language collision flag (M1.4 item 4) from the name-gen LLM call.
  // Advisory only; never feeds the base score. Absent on candidates generated
  // before the contract was extended (route treats absence as "none").
  crossLanguageCollision: crossLanguageCollisionSchema.optional(),
  // M2.3 — advisory verdict + deterministic reason strings. Derived purely
  // from the signals above; never changes the base score. Optional on rows
  // written before M2.3 (legacy clients ignore it). Populated for every
  // survivor of the professional-ready pipeline; Explore mode populates it
  // best-effort when enrichment + signals are available.
  verdict: verdictSchema.optional(),
  verdictReasons: z.array(z.string()).optional(),
  // M2.5 — "why this name survived": short evidence summary derived from the
  // filters/signals it passed (free TLD, low crowding, clean history, clear
  // web footprint, …). Free-signal only — no paid/PII source. Optional.
  survivalEvidence: z.array(z.string()).optional(),
  // Short model-authored naming rationale from the same name-generation call.
  // Advisory creative context only: never a score, availability, or legal signal.
  rationale: z.string().trim().min(1).max(240).optional(),
});
export type NameResult = z.infer<typeof nameResultSchema>;

// §8b POST /api/namespace (also MCP check_namespace)
export const namespaceRequestSchema = z.object({
  name: z.string().trim().min(1).max(64),
  ecosystem: z.enum(["python", "node", "rust", "go", "cli", "ai"]).optional(),
  sources: z.array(namespaceSourceSchema).optional(),
});
export type NamespaceRequest = z.infer<typeof namespaceRequestSchema>;

export const namespaceResponseSchema = z.object({
  name: z.string(),
  namespaces: z.record(namespaceSourceSchema, availSchema),
  checkedAt: z.string(),
});
export type NamespaceResponse = z.infer<typeof namespaceResponseSchema>;

export const suggestResponseSchema = z.object({
  results: z.array(nameResultSchema),
  // Present in professional-ready mode. These candidates passed domain and
  // registry/entity checks but were excluded by the precomputed web review.
  webRejected: z.array(nameResultSchema).optional(),
  // M1.9 — TLD budget truthfulness. The 100-check budget caps the per-name TLD
  // set at floor(MAX_CHECKS / candidates); ownableOnly further forces perName=1.
  // An explicit `endingsPerName` constraint (explore mode, M2.11) fixes perName
  // at the chosen value and caps the probed-name count at
  // floor(MAX_CHECKS / endingsPerName) so total checks stay ≤ 100. All three
  // modes can silently check a strict SUBSET of the caller's requested endings,
  // so the response reports exactly what was requested vs what was probed. The
  // per-name `tlds[]` on each row already reflects the checked set; these fields
  // give the rollup a UI needs to honestly say "X of Y endings checked".
  //   requestedTlds   — deduped, score-ranked TLD set the caller asked for
  //                     (or the API default). Lowercased; case/dupes collapsed.
  //   checkedTlds     — the per-name subset ACTUALLY handed to the provider.
  //                     Always a prefix of requestedTlds in score order, and
  //                     length ≤ floor(MAX_CHECKS / candidates) (or 1 in
  //                     ownableOnly mode, or the explicit `endingsPerName` in
  //                     explore mode when set).
  //   requestedTldCount / checkedTldCount — convenience lengths.
  //   capHit          — true iff checkedTlds is a strict subset of requestedTlds
  //                     (some requested endings were NOT checked). UIs MUST
  //                     surface this when true — never imply the full requested
  //                     set was probed when only a prefix was.
  // All optional for backward compatibility with clients deployed before M1.9.
  requestedTlds: z.array(z.string()).optional(),
  checkedTlds: z.array(z.string()).optional(),
  requestedTldCount: z.number().int().min(0).optional(),
  checkedTldCount: z.number().int().min(0).optional(),
  capHit: z.boolean().optional(),
  searchId: z.string(),
  // M2.1 — canonical mode that was applied to this request, after server-side
  // normalization of `searchMode` + legacy `ownableOnly`. Lets the client
  // render an honest mode badge even when it sent the legacy field. Optional
  // for backward compat with pre-M2.1 API responses.
  mode: searchModeSchema.optional(),
  // M2.2 — honest explanation of what the professional loop did. Populated in
  // professional mode. When the strict filters could not fill the requested
  // count, this string says so plainly (e.g. "Returned 3 of 5: 18 candidates
  // were rejected across 2 rounds for crowding, prior use, or web overlap.").
  // Empty/absent on a clean fill. Never silently return fewer without this.
  professionalSummary: z.string().optional(),
  // M2.2 — counters proving the ADR-9 budgets were honored. Total across BOTH
  // rounds. Lets the client (and an operator) verify "≤100/≤30/≤30" without
  // reading logs. Optional; absent on Explore-mode responses (all zero).
  budget: z
    .object({
      rounds: z.number().int().min(1).max(2),
      availabilityChecks: z.number().int().min(0),
      braveSearches: z.number().int().min(0),
      aiReviews: z.number().int().min(0),
      rejectedSinceRound1: z.number().int().min(0).optional(),
    })
    .optional(),
  // M2.5 — "find more clean names" affordance. Free-signal only (never carries
  // PII or paid-source output). The web client can use these hints to make a
  // follow-up /api/suggest request that avoids the rejection patterns the
  // professional loop just observed.
  //   instruction  — a short, human-readable refinement hint APPENDED to the
  //                  idea on the next call (mirrors the existing web
  //                  `instruction` UX, which is `${idea} — ${instruction}`).
  //   avoid        — names the loop rejected (with reasons). The web UI shows
  //                  these to the user as "we tried these and they failed".
  //                  They are NOT automatically resent to the model; the user
  //                  opts in by clicking "find more".
  findMore: z
    .object({
      instruction: z.string(),
      avoid: z
        .array(
          z.object({
            name: z.string(),
            reason: z.string(),
          }),
        )
        .max(30),
    })
    .optional(),
});
export type SuggestResponse = z.infer<typeof suggestResponseSchema>;

// Lightweight professionalization pass for the user's rough naming brief. This
// powers the web input "spark" action without running availability checks.
export const rewriteIdeaRequestSchema = z.object({
  idea: z.string().trim().min(10).max(420),
});
export type RewriteIdeaRequest = z.infer<typeof rewriteIdeaRequestSchema>;

export const rewriteIdeaResponseSchema = z.object({
  idea: z.string().trim().min(10).max(420),
});
export type RewriteIdeaResponse = z.infer<typeof rewriteIdeaResponseSchema>;

export const deepcheckRequestSchema = z.object({ name: z.string().trim().min(1).max(64) });
export type DeepcheckRequest = z.infer<typeof deepcheckRequestSchema>;

export const deepcheckResponseSchema = z.object({
  name: z.string(),
  web: webSearchSchema.nullable(), // null when BRAVE_API_KEY unset / upstream failed
});
export type DeepcheckResponse = z.infer<typeof deepcheckResponseSchema>;

// ---- M3.6 watchlists (spec §5) ----
// A watchlist row is created `watching` and transitions to `available_notified`
// after the 6h cron observes the domain become (or already be) available AND a
// notification has been delivered. `expired` is reserved for future use (the
// domain dropped off the TLD registry). The cron never re-notifies a row that
// is no longer in `watching` (status gate = the transactional idempotency guard).
export const watchlistStatusSchema = z.enum([
  "watching",
  "available_notified",
  "expired",
]);
export type WatchlistStatus = z.infer<typeof watchlistStatusSchema>;

// One watchlist row in API responses. Timestamps are ISO strings (the D1 row
// stores epoch-ms; the route converts on the way out so callers don't have to).
export const watchlistItemSchema = z.object({
  id: z.string(),
  domain: z.string(),
  status: watchlistStatusSchema,
  lastCheckedAt: z.string().nullable(),
  notifiedAt: z.string().nullable(),
  createdAt: z.string(),
  // P3 — registry expiry (ISO) when the RDAP source reported one at watch
  // creation; null/absent when unknown. Informational only.
  expiresAt: z.string().nullable().optional(),
});
export type WatchlistItem = z.infer<typeof watchlistItemSchema>;

// POST /api/watchlist req: { domain }
export const watchlistCreateRequestSchema = z.object({
  domain: z.string().trim().min(3).max(253),
});
export type WatchlistCreateRequest = z.infer<typeof watchlistCreateRequestSchema>;

// POST /api/watchlist res: { item }
export const watchlistCreateResponseSchema = z.object({
  item: watchlistItemSchema,
});
export type WatchlistCreateResponse = z.infer<typeof watchlistCreateResponseSchema>;

// GET /api/watchlist res: { items }
export const watchlistListResponseSchema = z.object({
  items: z.array(watchlistItemSchema),
});
export type WatchlistListResponse = z.infer<typeof watchlistListResponseSchema>;

// DELETE /api/watchlist/:id res: { deleted: true } | 404
export const watchlistDeleteResponseSchema = z.object({
  deleted: z.literal(true),
});
export type WatchlistDeleteResponse = z.infer<typeof watchlistDeleteResponseSchema>;

// ---- P5 email-verified access tier ----
// POST /api/access/verify res: { email, accessToken } — the token is an
// opaque stateless HMAC (`v1.<userId>.<expiryMs>.<hmac>`); the web presents
// it as `x-access-token` for quota elevation. Never an API key.
export const accessVerifyResponseSchema = z.object({
  email: z.string(),
  accessToken: z.string().min(16),
});
export type AccessVerifyResponse = z.infer<typeof accessVerifyResponseSchema>;

// ---- P4 shareable shortlists ----
// An anonymous, id-keyed snapshot of a result set. The POST body stores ONLY
// what the creator explicitly publishes (their shortlist rows + optional idea
// line); reads are unauthenticated by id. Ids are random URL-safe tokens —
// capability URLs, not access-controlled documents.
export const shortlistCreateRequestSchema = z.object({
  idea: z.string().trim().max(500).optional(),
  results: z.array(nameResultSchema).min(1).max(25),
});
export type ShortlistCreateRequest = z.infer<typeof shortlistCreateRequestSchema>;

export interface ShortlistSnapshot {
  idea?: string;
  results: z.infer<typeof nameResultSchema>[];
}

// POST /api/shortlist res: { id } — the client composes the share URL.
export const shortlistCreateResponseSchema = z.object({
  id: z.string().min(6).max(32),
});
export type ShortlistCreateResponse = z.infer<typeof shortlistCreateResponseSchema>;

// GET /api/shortlist/:id res — the stored snapshot verbatim.
export const shortlistGetResponseSchema = z.object({
  id: z.string(),
  shortlist: z.object({
    idea: z.string().optional(),
    results: z.array(nameResultSchema),
  }),
  createdAt: z.string(),
});
export type ShortlistGetResponse = z.infer<typeof shortlistGetResponseSchema>;

// ---- M3.1 MCP tools (/mcp — McpAgent, spec §5) ----
// The four Streamable-HTTP MCP tools mirror the HTTP routes but take a FLATTER
// input shape (no Turnstile, no nested envelope) because MCP clients (Claude
// Code, Inspector) call them programmatically with an api key, not via a
// browser. Each tool returns its route's JSON body verbatim as text content.
//
// These schemas are the single source of truth for the MCP tool INPUTS — the
// tool registrations in apps/api/src/mcp/server.ts build their Zod args from
// these, and apps/api/mcp/snapshots/*.json snapshot the resulting tool
// definitions so a test can detect drift.
//
// Auth: MCP is an AUTHENTICATED surface (decision in IMPLEMENTATION_PLAN.md
// M3.1). Anon callers are denied at the /mcp transport gate before any tool
// runs; the tools themselves never see an unauthenticated caller.

// suggest_domains — wraps POST /api/suggest (explore mode by default;
// professional mode requires a Pro key, enforced inside the wrapped route via
// the same Pro gate as the HTTP API).
export const mcpSuggestInputSchema = z.object({
  idea: z.string().trim().min(10).max(500),
  // Issue #7 — optional one-phrase creative steering ("naming infrastructure
  // for agent-built software"; avoid theme words the idea doesn't mean).
  direction: z.string().trim().min(1).max(300).optional(),
  tlds: z.array(z.string().min(1)).optional(),
  count: z.number().int().min(1).max(50).optional(),
  language: z.string().min(2).max(8).optional(),
  searchMode: searchModeSchema.optional(),
});
export type McpSuggestInput = z.infer<typeof mcpSuggestInputSchema>;

// check_availability — wraps POST /api/check.
export const mcpCheckInputSchema = z.object({
  names: z.array(z.string().min(1)).min(1).max(100),
});
export type McpCheckInput = z.infer<typeof mcpCheckInputSchema>;

// check_namespace — wraps POST /api/namespace.
export const mcpNamespaceInputSchema = z.object({
  name: z.string().trim().min(1).max(64),
  ecosystem: z.enum(["python", "node", "rust", "go", "cli", "ai"]).optional(),
  sources: z.array(namespaceSourceSchema).optional(),
});
export type McpNamespaceInput = z.infer<typeof mcpNamespaceInputSchema>;

// watch_domain — wraps POST /api/watchlist for the authenticated identity.
export const mcpWatchInputSchema = z.object({
  domain: z.string().trim().min(3).max(253),
});
export type McpWatchInput = z.infer<typeof mcpWatchInputSchema>;

// generate_logo — wraps POST /api/logo (Recraft vector logo generation).
export const mcpLogoInputSchema = z.object({
  name: z.string().trim().min(1).max(64),
  brief: z.string().trim().max(500).optional(),
  style: z.enum(["minimal", "playful", "techy", "editorial", "organic", "architectural"]).optional(),
  concepts: z.number().int().min(1).max(6).optional(),
});
export type McpLogoInput = z.infer<typeof mcpLogoInputSchema>;

// derive_brand_kit — wraps POST /api/brand-kit (tailored palette/type/voice).
export const mcpBrandKitInputSchema = z.object({
  name: z.string().trim().min(1).max(64),
  idea: z.string().trim().max(500).optional(),
  markSvg: z.string().optional(),
  paletteAnchor: z.enum(["forest", "slate", "clay", "surprise"]).optional(),
  // Issue #8 — fast mode: 2 palette directions instead of 8 (~2x faster).
  fast: z.boolean().optional(),
});
export type McpBrandKitInput = z.infer<typeof mcpBrandKitInputSchema>;

// ---- Brand kit / logo generation (binding: Notion "Logo Model Benchmark &
// Identity Spec — Jul 19, 2026"; docs/branding.md mirrors it; ADR-9 §14) ----
// Initial logo generation is FREE within the shared daily budget
// (FREE_LOGO_DAILY_BUDGET_CENTS; ≤3 concepts, 12/h/IP, plus a per-caller
// fair-share); rate-limited separately. Refinement stays Pro-only. The Recraft
// routing policy (2-3 candidates from EACH of the two Standard models; Pro
// model is targeted refinement only and is NOT in this surface) lives in the
// route.
// Every field is OPTIONAL except `name` so existing clients keep working when
// the contract gains new knobs — the server fills defaults from the binding
// Identity Spec.

// Canonical binding palette (Ink / Forest / Warm off-white). The same hexes
// are encoded in apps/web/public/brand/tokens.json; keep them in sync.
export const BRAND_PALETTE = {
  ink: "#18201d",
  forest: "#2f7658",
  bg: "#efeee8",
} as const;

export const logoPaletteSchema = z
  .object({
    ink: z.string().regex(/^#[0-9a-fA-F]{6}$/).default(BRAND_PALETTE.ink),
    forest: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
    bg: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
  })
  .default({});
export type LogoPalette = z.infer<typeof logoPaletteSchema>;

// The two Standard Recraft models that may be routed (binding policy).
// Pro (recraftv4-1-pro-vector) is NOT here — it is targeted refinement only.
export const DEFAULT_LOGO_MODELS = [
  "recraftv4-1-vector",
  "recraftv4-1-utility-vector",
] as const;

/**
 * Style hint threaded into every concept's prompt. Lets a caller steer the
 * aesthetic WITHOUT taking over color (logos stay monochrome; brand color is
 * applied later by brandkit/exports.ts).
 *  - minimal    -> extremely restrained, 1-2 shapes, confident negative space.
 *  - playful    -> friendly rounded forms, a touch of wit.
 *  - techy      -> precise, technical, geometric confidence.
 *  - editorial  -> refined humanist, serif-like elegance.
 */
export const logoStyleSchema = z.enum(["minimal", "playful", "techy", "editorial", "organic", "architectural"]);
export type LogoStyle = z.infer<typeof logoStyleSchema>;

/**
 * One creative direction label that `buildLogoConcepts` may produce
 * (monogram / abstract symbol / geometric mark) OR a 0-based index into that
 * list. When `concept` is set on the request, the route generates ONLY that
 * one direction (1 candidate) — enables progressive UI + regen-one. Default
 * (unset) = generate all concepts concurrently.
 */
export const logoConceptRefSchema = z.union([logoStyleSchema, z.string().min(1), z.number().int().min(0)]);
export type LogoConceptRef = z.infer<typeof logoConceptRefSchema>;

export const logoRequestSchema = z.object({
  // Brand name (typically a /api/suggest survivor).
  name: z.string().trim().min(1).max(64),
  // Optional product idea, used only as prompt context (never logged in full).
  brief: z.string().trim().max(500).optional(),
  // Palette override (defaults to the binding palette).
  palette: logoPaletteSchema,
  // Models to route. Defaults to BOTH Standard models per the binding policy.
  models: z
    .array(z.enum(["recraftv4-1-vector", "recraftv4-1-utility-vector"]))
    .min(1)
    .max(2)
    .default([...DEFAULT_LOGO_MODELS]),
  // Candidates per model. 1..3 (binding caps total candidates at 6).
  perModel: z.number().int().min(1).max(3).default(2),
  size: z.enum(["1024x1024"]).default("1024x1024"),
  // Number of distinct creative directions to author (1..6, default 3). Caps
  // the total image budget at 6 (binding hard cap).
  concepts: z.number().int().min(1).max(6).default(3),
  // Optional aesthetic hint threaded into every concept's prompt.
  style: logoStyleSchema.optional(),
  // Optional concept selector: a direction LABEL ("Monogram" / "Abstract
  // symbol" / "Geometric mark"), a 0-based index, OR (sentinel) one of the
  // style enums. When set, the route generates ONLY that direction -> exactly
  // 1 candidate. Default (unset) = all `concepts` directions, in parallel.
  concept: logoConceptRefSchema.optional(),
});
export type LogoRequest = z.infer<typeof logoRequestSchema>;

/**
 * POST /api/logo/refine request (binding: Pro model is REFINEMENT ONLY).
 *
 * Takes the user's SELECTED candidate SVG (`markSvg`) and asks the Pro Recraft
 * model ($0.30/image) to REBALANCE/REFINE the existing mark — cleaner curves,
 * better negative space — and apply the chosen brand-kit palette (controls.
 * colors = [primary, accent]). Pro is NEVER used for initial generation; it is
 * reached only via this opt-in route after the user clicks Refine.
 */
export const logoRefineRequestSchema = z.object({
  name: z.string().trim().min(1).max(64),
  // The selected candidate SVG (from POST /api/logo). Drives the "refine THIS
  // mark" prompt.
  markSvg: z.string().trim().min(1).max(20_000),
  // Brand-kit palette: { primary, accent } applied as Recraft controls.colors.
  // Both are optional independently so a caller can refine with one color.
  palette: z
    .object({
      primary: z.string().regex(/^#[0-9a-fA-F]{6}$/),
      accent: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
    })
    .optional(),
  brief: z.string().trim().max(500).optional(),
  size: z.enum(["1024x1024"]).default("1024x1024"),
});
export type LogoRefineRequest = z.infer<typeof logoRefineRequestSchema>;

// One generated candidate. `cached: true` means it came from KV (no spend).
// `concept` labels which creative direction produced this candidate
// (mono / abstract / geometric / …). Optional for backward compatibility with
// cache entries written before the concept-driven generator shipped.
export const logoCandidateSchema = z.object({
  model: z.string(),
  // Raw SVG text (already validated to parse as XML and contain an <svg>).
  svg: z.string(),
  prompt: z.string(),
  // Creative direction that produced this candidate. Surfaced in the UI instead
  // of cost/latency (those stay in the schema for the API log/metric path).
  concept: z.string().optional(),
  latencyMs: z.number().int().min(0),
  costUsd: z.number().min(0),
  // sha256 of the SVG (dedupe key + provenance).
  checksum: z.string(),
  cached: z.boolean(),
});
export type LogoCandidate = z.infer<typeof logoCandidateSchema>;

export const logoBudgetSchema = z.object({
  models: z.array(z.string()),
  perModel: z.number().int().min(1).max(3),
  totalImages: z.number().int().min(0).max(6),
  estimatedCostUsd: z.number().min(0),
});
export type LogoBudget = z.infer<typeof logoBudgetSchema>;

export const logoResponseSchema = z.object({
  name: z.string(),
  candidates: z.array(logoCandidateSchema),
  budget: logoBudgetSchema,
});
export type LogoResponse = z.infer<typeof logoResponseSchema>;

// ---- Brand kit — LLM-tailored identity (binding: Notion "Logo Identity Spec
// — Jul 19, 2026"; docs/branding.md; ADR-9 §14) ----
// The brand kit is TAILOR-MADE per (name + idea): an LLM call (cheap Kimi via
// Workers AI / AI Gateway — the same engine as name-gen) authors a UNIQUE
// palette / typography / voice / tagline so every brand gets a distinct
// identity rather than a fixed menu of the same options. ONLY the deterministic
// SVG exports (recolored mark, mono, inverse, favicon tile) stay model-free.
//
// The request/response contract is additive: every field except `name` is
// optional so existing clients keep working when the contract gains new knobs.
// The palette anchor keeps the binding defaults reachable when the LLM omits or
// errs on a color (§implementation: anchor is the safety net, NOT the menu).

// Palette anchor — biases the LLM's palette choice without forcing it. The
// binding default (binding "surprise" = free creative choice) keeps the kit
// unique; the named anchors pull near a known family so a caller can hint at a
// mood without re-implementing color theory.
export const paletteAnchorSchema = z.enum([
  "forest", // anchor near the binding green family (#2f7658)
  "slate", // cool, professional neutrals
  "clay", // warm, earthy terracotta family
  "surprise", // free creative choice (default)
]);
export type PaletteAnchor = z.infer<typeof paletteAnchorSchema>;

// One color in the LLM-authored palette. `role` is the design-token slot so the
// generated tokens.css/json map cleanly onto a real stylesheet. `name`/`rationale`
// are user-facing copy the model writes so the kit explains itself.
export const brandColorSchema = z.object({
  role: z.enum(["primary", "accent", "bg", "surface", "muted"]),
  hex: z.string().regex(/^#[0-9a-fA-F]{6}$/, "hex must be #rrggbb"),
  name: z.string().trim().max(60).optional(),
  rationale: z.string().trim().max(400).optional(),
});
export type BrandColor = z.infer<typeof brandColorSchema>;

export const brandTypographySchema = z.object({
  display: z.string().trim().min(1).max(80),
  body: z.string().trim().min(1).max(80),
  mono: z.string().trim().min(1).max(80),
  rationale: z.string().trim().max(600).optional(),
});
export type BrandTypography = z.infer<typeof brandTypographySchema>;

// Ready-to-use homepage messaging authored with the identity, rather than
// derived in the browser from a list of voice adjectives.
export const brandMessagingSchema = z.object({
  headline: z.string().trim().min(1).max(120),
  subheadline: z.string().trim().min(1).max(240),
  primaryCta: z.string().trim().min(1).max(40),
  secondaryCta: z.string().trim().min(1).max(40),
});
export type BrandMessaging = z.infer<typeof brandMessagingSchema>;

// The LLM-authored CORE of the kit. The model designs this end-to-end (palette
// >=4 roles, typography triple, tagline, voice, positioning, naming strategy,
// and practical launch messaging). zod is the validation gate — anything the
// model emits that does not match this shape is a hard failure (retry once on
// bad JSON only).
export const brandKitSchema = z.object({
  palette: z.array(brandColorSchema).min(4),
  typography: brandTypographySchema,
  tagline: z.string().trim().min(1).max(140),
  voice: z.array(z.string().trim().min(1).max(60)).min(3).max(5),
  positioning: z.string().trim().min(1).max(300),
  conceptName: z.string().trim().max(80).optional(),
  nameRationale: z.string().trim().min(1).max(400),
  audience: z.string().trim().min(1).max(240),
  brandPromise: z.string().trim().min(1).max(240),
  messaging: brandMessagingSchema,
});
export type BrandKit = z.infer<typeof brandKitSchema>;

// PHASE B — palette OPTIONS. The LLM returns MULTIPLE DISTINCT palette
// candidates so the user can pick one (fixes 'palette always the same' by
// offering real choice + variety). Each option is a complete role set
// (primary/accent/bg/surface/muted) plus a short id/label/rationale. The
// SELECTED palette is `kit.palette` (the first option by default); these
// options are the LLM's distinct candidates the UI renders as swatch rows.
// `id` is a stable slug the UI keys on; `label` is the user-facing family name
// (e.g. 'Warm & earthy'); `rationale` explains the mood in one line.
export const brandPaletteOptionSchema = z.object({
  id: z.string().trim().min(1).max(60),
  label: z.string().trim().min(1).max(80),
  palette: z.array(brandColorSchema).min(4),
  rationale: z.string().trim().max(400).optional(),
});
export type BrandPaletteOption = z.infer<typeof brandPaletteOptionSchema>;

// POST /api/brand-kit req. Only `name` is required; idea is product-brief
// context, markSvg is the selected logo candidate (drives deterministic
// exports), paletteAnchor biases the palette family.
export const brandKitRequestSchema = z.object({
  name: z.string().trim().min(1).max(64),
  idea: z.string().trim().max(500).optional(),
  markSvg: z.string().trim().max(20_000).optional(),
  paletteAnchor: paletteAnchorSchema.default("surprise"),
  // Issue #8 — fast mode: 2 palette directions instead of 8 (~2x faster).
  // Same JSON shape/validation; separate cache slot.
  fast: z.boolean().optional(),
});
export type BrandKitRequest = z.infer<typeof brandKitRequestSchema>;

// Deterministic usage guidance emitted alongside every kit (binding §7 usage
// rules). The numbers are fixed by the identity spec; the prohibited list is a
// stable, human-authored set so the model never invents usage rules.
export const brandKitUsageSchema = z.object({
  minSize: z.number().int().min(8),
  clearSpace: z.number().min(0),
  prohibited: z.array(z.string()),
});
export type BrandKitUsage = z.infer<typeof brandKitUsageSchema>;

// Deterministic SVG export bundle. `mark` is the caller-supplied mark verbatim
// (passed through when present); the others are deterministic transforms of it:
// recoloredMark (accent fills swapped to the kit palette accent), mono
// (currentColor), inverse (solid white), favicon (mark on a rounded palette.bg
// tile). All absent when markSvg was not supplied.
export const brandKitAssetsSchema = z.object({
  mark: z.string().optional(),
  recoloredMark: z.string().optional(),
  mono: z.string().optional(),
  inverse: z.string().optional(),
  favicon: z.string().optional(),
});
export type BrandKitAssets = z.infer<typeof brandKitAssetsSchema>;

export const brandKitResponseSchema = z.object({
  name: z.string(),
  kit: brandKitSchema,
  // Exactly three colorways authored for this name and creative direction.
  // The UI renders them as selectable swatch cards; picking one
  // re-derives tokens + assets CLIENT-SIDE from (kit with that palette, mark).
  // `kit.palette` is the SELECTED option (option[0] by default), so consumers
  // that read only `kit` keep working unchanged.
  paletteOptions: z.array(brandPaletteOptionSchema).length(3),
  // Ready-to-import design tokens, generated deterministically from the kit
  // palette + typography (mirrors apps/web/public/brand/tokens.* shape).
  tokensCss: z.string(),
  tokensJson: z.string(),
  // Markdown hand-off summary of the kit (buildBrandMd). Deterministic function
  // of (name, kit), so it is NOT cached — the route regenerates it per request.
  // Optional so pre-existing KV entries (authored before this field shipped)
  // still validate on a cache hit.
  brandMd: z.string().optional(),
  assets: brandKitAssetsSchema,
  usage: brandKitUsageSchema,
  cached: z.boolean(),
});
export type BrandKitResponse = z.infer<typeof brandKitResponseSchema>;
