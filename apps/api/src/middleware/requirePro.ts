import type { MiddlewareHandler } from "hono";
import type { AppEnv, Identity } from "./auth.ts";

/**
 * M3.5 Pro entitlement (spec §8b: Brave/deepcheck move behind Pro "when M3
 * auth+entitlement exist"; decision #8: anon Professional-ready 403s until a
 * Pro tier is manually assigned).
 *
 * `isPro` is the single tier check reused by every Pro-gate site:
 *   - rateLimit.ts  (M3.4 — Pro callers get elevated, key-scoped buckets)
 *   - requirePro    (M3.5 — Pro-only routes like /api/deepcheck)
 *   - suggest.ts    (M3.5 — Professional-ready mode requires Pro)
 *
 * The tier comes from the identity resolved by authMiddleware (D1 users.tier,
 * set only after the Bearer key is hash-verified). `null` / `undefined`
 * (anonymous, or auth middleware did not run) is NEVER Pro. There is
 * deliberately NO test-only escape hatch: a code path that forgets to run
 * authMiddleware cannot bypass this gate in production, because the same
 * "identity missing → not Pro" fallthrough makes the unit-test harness
 * (apps/api/test/_proHarness.ts) set a real Pro identity explicitly.
 */

/** True iff the resolved identity is a verified Pro-tier caller. */
export function isPro(identity: Identity | null | undefined): boolean {
  return identity?.tier === "pro";
}

/**
 * Shared 403 body for every Pro-gate site. `code: "forbidden"` (lowercase,
 * intentionally distinct from the UPPERCASE operational codes) is the stable
 * signal the M2 web state machine keys on to render an upgrade prompt — see
 * decision #8. This is a 403 (authorization), NOT a 429 (rate limit): the
 * caller is not being asked to slow down, they are not entitled to the action.
 */
export const PRO_REQUIRED_BODY = {
  error: {
    code: "forbidden",
    message: "This feature requires a Pro API key.",
  },
} as const;

/**
 * Mount on Pro-only routes (e.g. /api/deepcheck). Returns 403 `forbidden` when
 * the caller is not a verified Pro user. Identity must already be resolved
 * upstream by authMiddleware (mounted before this on /api/*); this middleware
 * only enforces the tier, it never re-reads the header or D1.
 */
export const requirePro: MiddlewareHandler<AppEnv> = async (c, next) => {
  if (!isPro(c.get("identity"))) {
    return c.json(PRO_REQUIRED_BODY, 403);
  }
  await next();
};

/**
 * POC-only escape hatch for the remaining Pro-only routes (/api/logo/refine,
 * /api/deepcheck). When the deployed Worker sets `PRO_GATED = "false"`, this
 * middleware lets anonymous callers through (still rate-limited). Default
 * (unset / "true") keeps the Pro gate. Use ONLY for live demos; REVERT before
 * launch. Initial /api/logo is NOT governed by this hatch: it uses
 * requireLogoAccess + FREE_LOGO_DAILY_BUDGET_CENTS.
 */
export const requireProUnlessOpen: MiddlewareHandler<AppEnv> = async (c, next) => {
  if (c.env.PRO_GATED === "false") {
    await next();
    return;
  }
  return requirePro(c, next);
};

/** Default shared daily budget (cents) for free initial logos: $10/day. */
export const DEFAULT_FREE_LOGO_DAILY_BUDGET_CENTS = 1000;

/**
 * Parse FREE_LOGO_DAILY_BUDGET_CENTS. Unset → default ($10). A safe
 * non-negative integer (number or digit string) → that value. Anything else
 * (typo, negative, float) → 0, which CLOSES free logos (fail closed). "0" is
 * the operator kill switch.
 */
export function freeLogoBudgetCents(env: { FREE_LOGO_DAILY_BUDGET_CENTS?: unknown }): number {
  const raw = env.FREE_LOGO_DAILY_BUDGET_CENTS;
  if (raw === undefined) return DEFAULT_FREE_LOGO_DAILY_BUDGET_CENTS;
  if (typeof raw === "number") return Number.isSafeInteger(raw) && raw >= 0 ? raw : 0;
  // JSON vars can bind arrays/objects; anything that is not a digit string closes.
  if (typeof raw !== "string") return 0;
  return /^\d+$/.test(raw) && Number.isSafeInteger(Number(raw)) ? Number(raw) : 0;
}

/**
 * Largest free reservation: 3 concepts × (one image + one quality retry, 2 × 8c).
 * The default free request (3 concepts) needs this much.
 */
export const MIN_FREE_LOGO_BUDGET_CENTS = 48;

/**
 * Permanent free tier for initial logos, bounded by the shared daily budget.
 * A budget that cannot admit one default (3-concept) request counts as closed
 * (paused 403), not as "exhausted" every day.
 */
export function freeLogosOpen(env: { FREE_LOGO_DAILY_BUDGET_CENTS?: unknown }): boolean {
  return freeLogoBudgetCents(env) >= MIN_FREE_LOGO_BUDGET_CENTS;
}

/** 403 body when free logos are closed (kill switch / invalid budget value). */
export const FREE_LOGOS_PAUSED_BODY = {
  error: {
    code: "forbidden",
    message: "Free logo generation is paused right now. Please try again later.",
  },
} as const;

export const requireLogoAccess: MiddlewareHandler<AppEnv> = async (c, next) => {
  if (freeLogosOpen(c.env) || isPro(c.get("identity"))) {
    await next();
    return;
  }
  return c.json(FREE_LOGOS_PAUSED_BODY, 403);
};
