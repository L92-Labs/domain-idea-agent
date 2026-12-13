import type { MiddlewareHandler } from "hono";
import type { RateLimitDecision } from "../do/rate-limiter.ts";
import type { AppEnv } from "./auth.ts";
import { isPro } from "./requirePro.ts";

/**
 * §10 token-bucket rate limiting, delegated to the RateLimiter DO. Apply via
 * `app.post("/api/suggest", rateLimit("suggest"), handler)`.
 *
 * M3.4 — the bucket is now TIER-DERIVED from the verified identity (populated
 * by authMiddleware, which runs before this on /api/*):
 *   - Pro caller  -> PRO_LIMITS[action] + a key-scoped bucket `key:<userId>`,
 *                    so each Pro key carries its OWN quota, fully isolated from
 *                    anon IP traffic. A Pro key can never be starved by a noisy
 *                    shared IP, and anon traffic can never consume a Pro key's
 *                    budget.
 *   - anyone else -> ANON_LIMITS[action] + `ip:<ip>` (the pre-M3 behavior).
 * The DO stays agnostic: it still receives (limit, windowSeconds) per call and
 * treats them as opaque.
 *
 * SECURITY (resolved M3.4): the Authorization header is now trusted ONLY AFTER
 * authMiddleware has verified it against D1 (UNIQUE hash index + constant-time
 * compare). A bare, unverified header is ignored — authMiddleware leaves
 * identity null, which falls through to the anon bucket. The earlier "we
 * intentionally do NOT trust x-api-key" warning is therefore retired: there is
 * no longer an unauthenticated bypass, because elevation now requires a key
 * that round-trips through the users table.
 */
export type RateLimitAction =
  | "suggest"
  | "check"
  | "deepcheck"
  | "namespace"
  | "event"
  | "watchlist"
  // Brand-kit logo generation (binding Notion "Logo Identity Spec — Jul 19,
  // 2026"). Free initial logos: non-Pro callers get 12/h per client IP (per
  // key only for verified keys with NO client IP, i.e. in-process MCP
  // subrequests) plus the shared daily budget; Pro keys use PRO_LIMITS.
  | "logo"
  // Brand-kit LLM-tailored identity (binding Notion "Logo Identity Spec — Jul
  // 19, 2026"). NOT Pro-gated (cheap Kimi call, like /api/suggest) but IS
  // rate-limited so the per-IP LLM spend stays bounded. Anon 20/h, pro 60/h.
  | "brandkit"
  // P4 — shareable shortlist writes (POST /api/shortlist). One D1 insert per
  // call; bounded so a single IP cannot fill the table via rapid POSTs.
  | "shortlist"
  // P5 — email-capture access tier (code request + verify). Writes to users
  // + KV and (worst case) one email per request; tightly bounded per IP.
  | "access"
  | "accessVerify"
  // P6 — self-serve free key issuance for email-verified users.
  | "accessKey";

const ANON_LIMITS = {
  suggest: { limit: 10, window: 3600 },
  check: { limit: 100, window: 3600 },
  deepcheck: { limit: 50, window: 3600 },
  // §8b namespace enrichment: 12 upstream probes per call (ecosystem-resolved).
  // 30/hour/IP is generous for interactive use but caps fan-out abuse.
  namespace: { limit: 30, window: 3600 },
  // M3.8 — client-side action/handoff metrics endpoint (POST /api/event).
  // Anonymous, so a single bad actor could otherwise flood the log stream.
  // 60/h/IP comfortably covers a normal session (≈30 events) while bounding
  // log-volume abuse. Authenticated Pro callers do NOT need elevation here —
  // these events are fire-and-forget telemetry, not feature work.
  event: { limit: 60, window: 3600 },
  // M3.6 — watchlist writes (POST /api/watchlist). Auth-required at the route,
  // so the anon branch here effectively governs free-tier identity callers.
  // Bounded well below the per-user row cap to stop a single key from filling
  // the table via rapid POSTs; the per-user cap (routes/watchlist.ts) is the
  // hard ceiling on total rows.
  watchlist: { limit: 30, window: 3600 },
  // Brand-kit logo generation. Unused for non-Pro callers: rateLimit()
  // special-cases "logo" to 12/hour (free initial logos). Kept so the lookup
  // table stays exhaustive.
  logo: { limit: 12, window: 3600 },
  // Brand-kit LLM-tailored identity (NOT Pro-gated — cheap Kimi call, like
  // /api/suggest). 20/hour/IP comfortably covers interactive iteration (each
  // call authors one unique kit; KV cache hits are free and do not consume the
  // bucket because the route short-circuits before the LLM call — but the DO
  // still stamps the header on every request, so a human sees the true ceiling
  // in wrangler tail).
  brandkit: { limit: 60, window: 3600 },
  // P4 — shareable shortlist writes. 20/h/IP covers real sharing (a user
  // shares a shortlist once per meaningful revision) while bounding table
  // growth from scripted abuse. Reads (GET) are unauthenticated and cheap;
  // they are not rate-limited.
  shortlist: { limit: 20, window: 3600 },
  // P5 — access codes. 5 code requests/h/IP bounds email spend; 20 verifies/h
  // leaves brute force at ~2k tries/hour against a 1e6 code space with a
  // 10-minute TTL — not viable.
  access: { limit: 5, window: 3600 },
  accessVerify: { limit: 20, window: 3600 },
  // P6 — self-serve key minting. A user needs this once, ever; 3/h/IP covers
  // retries while bounding key-farming behind stolen access tokens.
  accessKey: { limit: 3, window: 3600 },
} as const;
// Pro pays for heavier per-request work (Professional-ready wider-web screen,
// on-demand deepcheck), so the per-key ceilings sit meaningfully above the
// anon buckets. These bound how OFTEN a Pro key may fire a request; ADR-9's
// per-request Brave/AI caps bound the cost of each individual call, and are
// unchanged.
const PRO_LIMITS = {
  suggest: { limit: 60, window: 3600 },
  check: { limit: 1000, window: 3600 },
  // Pro deepcheck ceiling is 4x the anon 50/h (AGENTS.md §8b specifies 50/h/IP
  // for anon). Pro pays for heavier on-demand Brave+AI screening, so the per-HOUR
  // budget is higher; ADR-9's PER-REQUEST bounds (1 Brave + 1 AI per call, no
  // fan-out) are unchanged and still cap the cost of each individual call. This
  // divergence from the §8b anon figure should be recorded in Notion §15.
  deepcheck: { limit: 200, window: 3600 },
  namespace: { limit: 300, window: 3600 },
  // M3.8 — same ceiling as anon. Telemetry only; Pro does not buy more log lines.
  event: { limit: 60, window: 3600 },
  // M3.6 — Pro keys may manage more watches faster, still under the per-user cap.
  watchlist: { limit: 200, window: 3600 },
  // Brand-kit logo generation for Pro keys: 200/hour per key (up to 6
  // candidates per call), additionally bounded by the per-key daily Recraft
  // spend cap (core/logo/spend.ts). Pro keys bypass the shared free budget.
  logo: { limit: 200, window: 3600 },
  // Brand-kit LLM-tailored identity. NOT Pro-gated (cheap Kimi call), but Pro
  // keys get a higher ceiling since they are the heavier iteration audience.
  // 60/hour per key covers a serious brand-exploration session; KV cache hits
  // (identical name|idea|anchor) skip the LLM call and effectively cost nothing.
  brandkit: { limit: 60, window: 3600 },
  shortlist: { limit: 60, window: 3600 },
  access: { limit: 20, window: 3600 },
  accessVerify: { limit: 40, window: 3600 },
  accessKey: { limit: 10, window: 3600 },
} as const;

/**
 * P5 — email-verified free tier. Applies ONLY to the actions listed here;
 * every other action keeps its anon ceiling even for verified callers. Deep
 * check is elevated modestly (50→100/h) since it is the explicit per-name
 * action power users hit; ADR-9 per-request caps are unchanged.
 */
const EMAIL_VERIFIED_LIMITS = {
  suggest: { limit: 60, window: 3600 },
  deepcheck: { limit: 100, window: 3600 },
} as const;

function anonBucketKey(c: {
  req: { header: (n: string) => string | undefined };
}): string {
  const ip =
    c.req.header("cf-connecting-ip") ??
    c.req.header("x-forwarded-for")?.split(",")[0]?.trim();
  return `ip:${ip ?? "unknown"}`;
}

export function rateLimit(action: RateLimitAction): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const identity = c.get("identity");
    const pro = isPro(identity);
    const bucket = pro ? PRO_LIMITS[action] : action === "logo"
      ? { limit: 12, window: 3600 }
      : ANON_LIMITS[action];
    let limit: number = bucket.limit;
    const windowSeconds: number = bucket.window;
    // P5 — email-verified free tier: elevate the suggest-shaped buckets (the
    // same bucket the web's search + rewrite share) from the per-IP anon
    // quota to a per-account quota. Pro keys are unaffected (they key off
    // `identity`, matched first below).
    const access = c.get("access") ?? null;
    if (!pro && access && (action === "suggest" || action === "deepcheck")) {
      limit = Math.max(limit, EMAIL_VERIFIED_LIMITS[action]?.limit ?? limit);
    }
    // Bucket precedence: Pro key > email-verified account > anon IP. Free logos:
    // a verified key WITHOUT a client IP (in-process MCP subrequests) gets its
    // own logo bucket instead of one global `ip:unknown` bucket shared by every
    // free MCP caller. With a client IP, free keys stay on the 12/h/IP bucket.
    const hasClientIp = Boolean(
      c.req.header("cf-connecting-ip") ?? c.req.header("x-forwarded-for"),
    );
    const key = (pro || (action === "logo" && !hasClientIp)) && identity
      ? `key:${identity.userId}`
      : access
        ? `email:${access.userId}`
        : anonBucketKey(c);

    const id = c.env.RATE_LIMITER.idFromName(`${action}:${key}`);
    // RPC stub — `take` is the DO method, typed via the class.
    const stub = c.env.RATE_LIMITER.get(id) as unknown as {
      take(
        key: string,
        action: string,
        cost: number,
        limit: number,
        windowSeconds: number,
      ): Promise<RateLimitDecision>;
    };
    const decision = await stub.take(`${action}:${key}`, action, 1, limit, windowSeconds);

    c.header("X-RateLimit-Limit", String(limit));
    c.header("X-RateLimit-Remaining", String(decision.remaining));

    if (!decision.allowed) {
      return c.json(
        { error: { code: "RATE_LIMITED", message: "Too many requests. Please slow down." } },
        429,
        { "Retry-After": String(Math.max(1, Math.ceil(decision.retryAfter))) },
      );
    }
    await next();
  };
}
