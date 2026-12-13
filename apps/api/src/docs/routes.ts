/**
 * M4.1 — Route catalog: the single source of truth for the API reference.
 *
 * Every HTTP route exposed by `apps/api/src/app.ts` is described here exactly
 * once, in the shape the OpenAPI 3.1 + Markdown generators consume. The
 * request/response bodies reference the Zod schemas in `packages/schemas`
 * (the API contract), so the generated reference can NEVER drift from the
 * contract without this file changing too — and the sync test
 * (apps/api/test/api-reference.sync.test.ts) regenerates from this catalog
 * and fails on any byte-level diff vs. the committed docs.
 *
 * Adding a new route is therefore three deliberate steps:
 *   1. Add/extend the Zod schema in packages/schemas.
 *   2. Mount the route in apps/api/src/app.ts (+ routes/*.ts).
 *   3. Add a RouteSpec entry here, then run `pnpm docs:api` and commit the diff.
 *
 * This module imports ONLY:
 *   - `@domain-idea-agent/schemas` (the contract — already a workspace dep)
 *   - `zod` (already a workspace dep)
 *   - `../mcp/tool-meta.ts` (the MCP tool metadata, so the `/mcp` section and
 *     the live tool registrations stay in lockstep)
 *
 * It is never imported by the Worker entry graph (index.ts → app.ts → routes),
 * so it — and its zod-to-json-schema consumer — is tree-shaken out of the
 * deployed bundle. The `wrangler deploy --dry-run` output confirms this.
 */
import type { ZodType } from "zod";
import {
  apiErrorSchema,
  checkRequestSchema,
  checkResponseSchema,
  deepcheckRequestSchema,
  deepcheckResponseSchema,
  healthSchema,
  namespaceRequestSchema,
  namespaceResponseSchema,
  rewriteIdeaRequestSchema,
  rewriteIdeaResponseSchema,
  suggestRequestSchema,
  suggestResponseSchema,
  watchlistCreateRequestSchema,
  watchlistCreateResponseSchema,
  watchlistDeleteResponseSchema,
  watchlistListResponseSchema,
  shortlistCreateRequestSchema,
  shortlistCreateResponseSchema,
  shortlistGetResponseSchema,
  accessVerifyResponseSchema,
} from "@domain-idea-agent/schemas";

/** Auth model for a route (drives the OpenAPI security + the Markdown badge). */
export type AuthModel =
  // No auth at all.
  | "none"
  // Anonymous allowed (Turnstile-gated where noted); a Bearer key only elevates quotas.
  | "optional"
  // A verified Bearer API key is REQUIRED — anonymous callers get 401.
  | "required"
  // A Pro-tier Bearer key is REQUIRED — anon/free get 403.
  | "pro";

/** One response status code entry. */
export interface ResponseSpec {
  description: string;
  schema?: ZodType;
  contentType?: "application/json";
}

/** One documented HTTP route. */
export interface RouteSpec {
  method: "GET" | "POST" | "DELETE";
  /** OpenAPI-style path, e.g. `/api/watchlist/{id}`. */
  path: string;
  operationId: string;
  summary: string;
  description: string;
  tags: string[];
  auth: AuthModel;
  /** Operator-facing rate-limit note (rendered verbatim in the Markdown). */
  rateLimit?: string;
  /** True when anonymous callers must pass a Turnstile token. */
  turnstile?: boolean;
  /** Request body schema (omitted for GET / no-body routes). */
  requestBody?: {
    schema: ZodType;
    description?: string;
  };
  /** Responses keyed by status code. */
  responses: Record<number, ResponseSpec>;
}

/**
 * The standard §4 error envelope used by every non-2xx response. Imported once
 * and referenced by every error entry so the rendered shape stays uniform.
 */
const errorResponse = (description: string): ResponseSpec => ({
  description,
  schema: apiErrorSchema,
  contentType: "application/json",
});

/**
 * The catalog. Ordered to match the README's mental model: health → core
 * pipeline (suggest/check) → enrichment (namespace/deepcheck) → rewrite →
 * watchlist → telemetry → handoff. The OpenAPI tags mirror these groupings.
 */
export const ROUTES: readonly RouteSpec[] = [
  {
    method: "GET",
    path: "/healthz",
    operationId: "health",
    summary: "Liveness probe + active availability provider",
    description:
      "Returns `200` with `{ ok: true, provider }` as long as the Worker is reachable and the configured availability provider (registrar | rdap | hybrid) constructed successfully. Constructing the provider validates the required runtime secrets, so a misconfigured hybrid deployment fails closed here instead of reporting false health.",
    tags: ["System"],
    auth: "none",
    responses: {
      200: {
        description: "Worker is healthy; names the active availability provider.",
        schema: healthSchema,
        contentType: "application/json",
      },
    },
  },
  {
    method: "POST",
    path: "/api/suggest",
    operationId: "suggest",
    summary: "Generate ranked domain candidates for an idea",
    description:
      "The core pipeline. Generates a fixed candidate pool from the idea + constraints, scores each name on a TLD-independent base (brandability/length/pronounceability/clean/trademark), then attaches a ranked `tlds[]` array per name with per-ending availability, price, and (in professional mode) enrichment + advisory verdict.\n\n" +
      "**Modes** (M2.1): `explore` (default) is free-signal only — zero Brave/AI web-review calls (ADR-9). `professional` runs a bounded wider-web screen (≤30 Brave searches, ≤30 AI reviews, at most two rounds) and is **Pro-gated**. The canonical field is `constraints.searchMode`; the legacy `constraints.ownableOnly` is still accepted for rolling deployment.\n\n" +
      "**TLD truth** (M1.9): the 100-check availability budget can cap the per-name TLD set; the response reports `requestedTlds` vs. `checkedTlds` + a `capHit` flag so a caller never assumes the full requested set was probed.",
    tags: ["Core"],
    auth: "optional",
    rateLimit:
      "Anon: suggest bucket (per-IP token bucket). Pro: elevated key-scoped bucket. Professional mode additionally requires a Pro key.",
    turnstile: true,
    requestBody: {
      schema: suggestRequestSchema,
      description: "Idea + optional constraints + (anon) Turnstile token.",
    },
    responses: {
      200: {
        description:
          "One `NameResult` row per unique candidate, with ranked `tlds[]`. Includes mode/budget truth fields and (professional mode) `webRejected`, `budget`, `findMore`.",
        schema: suggestResponseSchema,
        contentType: "application/json",
      },
      400: errorResponse("Validation error (bad idea/constraints/Turnstile)."),
      403: errorResponse("Professional mode requested without a Pro-tier key."),
      429: errorResponse("Rate limit exceeded (anon or key-scoped bucket)."),
      503: errorResponse("Upstream name-generation provider unavailable."),
    },
  },
  {
    method: "POST",
    path: "/api/suggest/stream",
    operationId: "suggestStream",
    summary: "Suggest pipeline as a progressive NDJSON stream",
    description:
      "The exact `/api/suggest` pipeline, streamed: one JSON event per line (`status` stage changes, provisional `rows` after availability and after research, then the authoritative `results` / `rejected` / `summary` events, terminal `done`). Progress events are hints only — the final `results` event is the validated shortlist. Guards (Turnstile, Pro gating, rate limits) are identical and still return plain JSON errors before the stream starts. Older clients can ignore the stream entirely and keep using `/api/suggest`.",
    tags: ["Core"],
    auth: "optional",
    rateLimit: "Shares the suggest bucket (per-IP / key-scoped).",
    turnstile: true,
    requestBody: {
      schema: suggestRequestSchema,
      description: "Identical body to /api/suggest.",
    },
    responses: {
      200: {
        description:
          "`application/x-ndjson` — one JSON pipeline event per line, flushed per stage.",
      },
      400: errorResponse("Validation error (bad idea/constraints/Turnstile)."),
      403: errorResponse("Professional mode requested without a Pro-tier key."),
      429: errorResponse("Rate limit exceeded (anon or key-scoped bucket)."),
      503: errorResponse("Upstream name-generation provider unavailable."),
    },
  },
  {
    method: "POST",
    path: "/api/check",
    operationId: "check",
    summary: "Check availability for 1–100 fully-qualified domains",
    description:
      "Cache-first (spec §6) availability check. Per-domain results come from the active provider (registrar/rdap/hybrid) on cache misses; `available: null` means the provider was inconclusive (e.g. a TLD with no RDAP server) — never guess. Input order is preserved; invalid/duplicate names are dropped.",
    tags: ["Core"],
    auth: "optional",
    rateLimit: "Anon: check bucket (per-IP). Pro: elevated key-scoped bucket.",
    requestBody: {
      schema: checkRequestSchema,
      description: "Array of 1–100 fully-qualified domain names.",
    },
    responses: {
      200: {
        description: "Per-domain availability result, in input order.",
        schema: checkResponseSchema,
        contentType: "application/json",
      },
      400: errorResponse("Validation error (no valid domain names)."),
      429: errorResponse("Rate limit exceeded."),
    },
  },
  {
    method: "POST",
    path: "/api/namespace",
    operationId: "namespace",
    summary: "Check a bare name across builder-namespace registries",
    description:
      "Resolves the source set via the ecosystem map (`sources[]` wins, then `ecosystem`, then the default set) and runs cache-first namespace probes (github, npm, pypi, docker, …). Per-source failures degrade to `unknown`; the route never 5xxs on a flaky upstream. A read-only `GITHUB_TOKEN` (when configured) lifts the GitHub probe from 60/h to 5000/h.",
    tags: ["Enrichment"],
    auth: "optional",
    rateLimit: "Anon: 30/hour/IP (§8b namespace bucket).",
    requestBody: {
      schema: namespaceRequestSchema,
      description: "Bare name + optional ecosystem/sources selector.",
    },
    responses: {
      200: {
        description: "Per-source availability for the requested name.",
        schema: namespaceResponseSchema,
        contentType: "application/json",
      },
      400: errorResponse("Validation error."),
      429: errorResponse("Rate limit exceeded (30/hour/IP anon)."),
    },
  },
  {
    method: "POST",
    path: "/api/deepcheck",
    operationId: "deepcheck",
    summary: "On-demand live web search for one name (Pro-only)",
    description:
      "Single-name, user-triggered wider-web screen: a Brave SERP search followed by an AI review that classifies the footprint (`clear | light | moderate | strong`). `web` is `null` when `BRAVE_API_KEY` is unset or Brave errors. This is the same web-analysis pass that professional-mode `/api/suggest` runs internally, exposed for one name on demand.",
    tags: ["Enrichment"],
    auth: "pro",
    rateLimit: "Pro: deepcheck bucket. Anon/free callers are 403'd before any paid call.",
    requestBody: {
      schema: deepcheckRequestSchema,
      description: "A single bare name to deep-check.",
    },
    responses: {
      200: {
        description:
          "Name + web footprint. `web` is null when Brave is unavailable upstream.",
        schema: deepcheckResponseSchema,
        contentType: "application/json",
      },
      400: errorResponse("Validation error."),
      403: errorResponse("Pro tier required (anon/free denied before any paid call)."),
      429: errorResponse("Rate limit exceeded."),
    },
  },
  {
    method: "POST",
    path: "/api/rewrite",
    operationId: "rewrite",
    summary: "Refine a rough idea into a professional naming brief",
    description:
      "Focused \"spark\" pass that rewrites a rough naming brief into a sharper one. It intentionally runs NO availability, namespace, or web-footprint checks — those stay in `/api/suggest`. Use it to tighten the idea before generating candidates.",
    tags: ["Core"],
    auth: "optional",
    rateLimit: "Shares the suggest bucket (per-IP / key-scoped).",
    requestBody: {
      schema: rewriteIdeaRequestSchema,
      description: "The rough idea to refine (10–420 chars).",
    },
    responses: {
      200: {
        description: "The refined idea, ready to feed to /api/suggest.",
        schema: rewriteIdeaResponseSchema,
        contentType: "application/json",
      },
      400: errorResponse("Validation error."),
      429: errorResponse("Rate limit exceeded."),
      502: errorResponse("Upstream name-generation provider failed."),
    },
  },
  {
    method: "GET",
    path: "/api/watchlist",
    operationId: "watchlistList",
    summary: "List the caller's watched domains",
    description:
      "Returns every watchlist row owned by the verified caller, newest first. Anonymous callers get 401 — watchlists are identity-required (there is no useful anonymous behavior).",
    tags: ["Watchlist"],
    auth: "required",
    responses: {
      200: {
        description: "Watchlist rows owned by the caller.",
        schema: watchlistListResponseSchema,
        contentType: "application/json",
      },
      401: errorResponse("No verified API key (watchlists are identity-required)."),
    },
  },
  {
    method: "POST",
    path: "/api/watchlist",
    operationId: "watchlistCreate",
    summary: "Add a domain to the caller's watchlist",
    description:
      "Creates a watch for the verified caller. Idempotent on the (user, domain) pair — re-POSTing the same domain returns the existing row. The 6h cron re-checks availability and emails the owner on a taken-to-available transition (status moves to `available_notified`). Hard cap of 50 active watches per user.",
    tags: ["Watchlist"],
    auth: "required",
    rateLimit: "Anon/free: 30/h. Pro: 200/h. Per-user row cap of 50 watches.",
    requestBody: {
      schema: watchlistCreateRequestSchema,
      description: "The fully-qualified domain to watch.",
    },
    responses: {
      201: {
        description: "Newly created watch (or the existing row on idempotent re-POST).",
        schema: watchlistCreateResponseSchema,
        contentType: "application/json",
      },
      400: errorResponse("Validation error (malformed domain)."),
      401: errorResponse("No verified API key."),
      422: errorResponse("Watchlist full (50/watch cap) — delete one first."),
      429: errorResponse("Rate limit exceeded."),
    },
  },
  {
    method: "DELETE",
    path: "/api/watchlist/{id}",
    operationId: "watchlistDelete",
    summary: "Remove a domain from the caller's watchlist",
    description:
      "Owner-scoped deletion. A row that does not exist OR belongs to another user both surface as 404 — the SQL `WHERE user_id = ?` makes the distinction invisible so a leaked id is not an oracle.",
    tags: ["Watchlist"],
    auth: "required",
    responses: {
      200: {
        description: "Deleted.",
        schema: watchlistDeleteResponseSchema,
        contentType: "application/json",
      },
      401: errorResponse("No verified API key."),
      404: errorResponse("No such watchlist id for this caller."),
    },
  },
  {
    method: "GET",
    path: "/api/handoff",
    operationId: "handoff",
    summary: "Counted redirect to the account-neutral registrar",
    description:
      "Server-side 302 to the hardcoded, account-neutral Cloudflare Registrar handoff URL. Exists so the \"user clicked Buy\" conversion event is measurable server-side (a single `console.log` metric line keyed by TLD), not only via best-effort client telemetry. No account id, operator info, or per-user token is forwarded; the `domain` query is used only to derive the TLD for the metric. Invalid domains still 302 (the navigation intent was real).",
    tags: ["System"],
    auth: "none",
    responses: {
      302: {
        description: "Redirect to the Cloudflare Registrar handoff URL.",
      },
    },
  },
  {
    method: "POST",
    path: "/api/event",
    operationId: "event",
    summary: "Anonymous client telemetry (fire-and-forget)",
    description:
      "The web client fires a one-line JSON event for measurable in-product actions (copy, shortlist, compare, find-more, refine-language, handoff click). The server's ONLY job is to drop these onto `console.log` inside the standard metric envelope — there is no Analytics Engine, no D1/KV write; log retention IS the retention contract. A strict event-name allowlist bounds the volume. Returns 204 on success and on soft-failure; telemetry must never become a UX problem.",
    tags: ["System"],
    auth: "none",
    rateLimit: "60/hour/IP (anon event bucket).",
    responses: {
      204: { description: "Accepted (no body). Also returned for soft-failures." },
      400: errorResponse("Validation error (unknown event / malformed props)."),
      413: errorResponse("Payload too large (>1024 bytes)."),
      429: errorResponse("Rate limit exceeded."),
    },
  },
  {
    method: "POST",
    path: "/api/access/request",
    operationId: "accessRequest",
    summary: "Send a verification code to an email (P5 access tier)",
    description:
      "Sends a 6-digit code via the configured email adapter and stores it in KV for 10 minutes (one-time use, 60 s per-email resend throttle). ALWAYS returns 204 — the response never reveals whether the address is known. Requires `ACCESS_TOKEN_SECRET`; without it the route 503s and the whole access tier degrades to off.",
    tags: ["Access"],
    auth: "none",
    rateLimit: "5/h per IP (access bucket).",
    responses: {
      204: { description: "Code sent (or silently dropped for an undeliverable address)." },
      400: errorResponse("Validation error (malformed email)."),
      403: errorResponse("Turnstile check failed (when wired)."),
      429: errorResponse("A code was sent recently — wait before retrying."),
      503: errorResponse("Access tier not configured (ACCESS_TOKEN_SECRET missing)."),
    },
  },
  {
    method: "POST",
    path: "/api/access/verify",
    operationId: "accessVerify",
    summary: "Exchange a code for an access token",
    description:
      "Verifies the 6-digit code (one-time use) and returns a stateless HMAC access token (30 d). The browser presents it as `x-access-token` on suggest/rewrite/deepcheck to draw from the elevated email-verified quota (e.g. suggest 60/h vs the 10/h anon IP bucket). No D1 read on the hot path; rotate `ACCESS_TOKEN_SECRET` to revoke every token.",
    tags: ["Access"],
    auth: "none",
    rateLimit: "20/h per IP (accessVerify bucket).",
    responses: {
      200: {
        description: "The verified email + access token.",
        schema: accessVerifyResponseSchema,
        contentType: "application/json",
      },
      400: errorResponse("Validation error."),
      403: errorResponse("Wrong or expired code."),
      429: errorResponse("Rate limit exceeded."),
      503: errorResponse("Access tier not configured."),
    },
  },
  {
    method: "POST",
    path: "/api/shortlist",
    operationId: "shortlistCreate",
    summary: "Publish a shareable shortlist snapshot",
    description:
      "Stores the posted result rows (1–25 `NameResult`s + optional idea line) as an anonymous D1 snapshot and returns a random capability id. The client composes the `/s/{id}` share URL; anyone holding the id can read the snapshot. No account, no PII — the body stores only what the creator chose to publish. Availability was verified at creation time and may go stale; readers are warned in the UI.",
    tags: ["Shortlist"],
    auth: "none",
    rateLimit: "Anon: 20/h per IP. Pro: 60/h per key.",
    requestBody: {
      schema: shortlistCreateRequestSchema,
      description: "The shortlist rows to publish (1–25) + optional idea line.",
    },
    responses: {
      200: {
        description: "The capability id for the new snapshot.",
        schema: shortlistCreateResponseSchema,
        contentType: "application/json",
      },
      400: errorResponse("Validation error (empty or oversized results array)."),
      429: errorResponse("Rate limit exceeded."),
      503: errorResponse("Snapshot write failed (D1 unavailable)."),
    },
  },
  {
    method: "GET",
    path: "/api/shortlist/{id}",
    operationId: "shortlistGet",
    summary: "Read a shared shortlist snapshot",
    description:
      "Returns the stored snapshot verbatim plus its creation timestamp. Unauthenticated by design — the random 12-character id is the capability; unknown or malformed ids return 404 without distinguishing the two cases.",
    tags: ["Shortlist"],
    auth: "none",
    responses: {
      200: {
        description: "The stored snapshot.",
        schema: shortlistGetResponseSchema,
        contentType: "application/json",
      },
      404: errorResponse("Unknown or malformed id."),
      502: errorResponse("Stored payload is unreadable."),
    },
  },
] as const;
