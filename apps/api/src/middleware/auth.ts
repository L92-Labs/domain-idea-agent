import type { MiddlewareHandler } from "hono";
import type { Env } from "../index.ts";
import {
  constantTimeEqual,
  hashApiKey,
  parseBearerToken,
} from "../core/identity.ts";
import { getUserByKeyHash } from "../core/db.ts";

/**
 * M3 identity resolution middleware (spec §5; reference pattern ../clerk).
 *
 * Resolves the caller from `Authorization: Bearer sk_live_<32hex>` against the
 * D1 `users.api_key_hash` column (sha256 of the raw key) and stores the result
 * on the Hono context as `identity`.
 *
 * NON-BLOCKING (binding): a missing, malformed, or unknown key MUST NOT fail
 * the request — the caller is simply treated as anonymous (`identity = null`).
 * This is deliberate:
 *   - Public web traffic never sends a key, so it must pass through unchanged.
 *   - Failing on a bad key would create an oracle that lets an attacker probe
 *     whether a candidate key is valid by observing 401 vs 200. Instead the
 *     only observable difference between "no key" and "wrong key" is the tier
 *     applied downstream (rate buckets, Pro gating), which is the intended
 *     contract.
 *
 * Downstream middleware/handlers read `c.get('identity')`:
 *   - `null`                         → anonymous (today's default).
 *   - `{ userId, tier: 'free' }`     → authenticated free tier.
 *   - `{ userId, tier: 'pro' }`      → authenticated Pro (M3.5 gates deepcheck
 *                                       + professional-ready behind this).
 *
 * Tier elevation (key-scoped rate buckets, Pro gating) lands in the follow-on
 * phases that consume this middleware; Phase 1 only populates the context.
 */

/** Resolved identity stored on the Hono context. `null` = anonymous. */
export interface Identity {
  readonly userId: string;
  readonly tier: string;
}

/**
 * Hono Variables populated by this middleware. Declared here so the app
 * (`apps/api/src/index.ts`) can type its `Variables` map once and so any
 * handler can read `c.get('identity')` type-safely.
 */
export interface AppVariables {
  identity: Identity | null;
  /**
   * P5 — email-verified access identity (browser quota elevation), resolved
   * by accessMiddleware on the suggest-shaped paths BEFORE rateLimit. Absent
   * (undefined) on paths without that middleware; null when unresolved.
   */
  access?: import("../core/access.ts").AccessIdentity | null;
}

/** Shared Hono env (Bindings + Variables) for the app and this middleware. */
export type AppEnv = { Bindings: Env; Variables: AppVariables };

/**
 * Resolve identity for the current request. See file header for the non-blocking
 * contract. Errors from the D1 lookup are caught and logged — the request
 * degrades to anonymous rather than 500-ing (an identity outage must not take
 * the public API down).
 */
export const authMiddleware = (): MiddlewareHandler<AppEnv> => async (c, next) => {
  const token = parseBearerToken(c.req.header("authorization"));
  if (token === null) {
    c.set("identity", null);
    await next();
    return;
  }

  try {
    const providedHash = await hashApiKey(token);
    const user = await getUserByKeyHash(c.env.DB, providedHash);
    if (user !== null && user.api_key_hash !== null) {
      // The D1 lookup already matched on the UNIQUE hash index; compare again
      // in constant time as defense-in-depth so this step is oracle-free even
      // if the lookup strategy ever changes (e.g. a prefix scan).
      if (constantTimeEqual(providedHash, user.api_key_hash)) {
        c.set("identity", { userId: user.id, tier: user.tier });
        await next();
        return;
      }
    }
  } catch {
    // Never fail the request on a lookup error: degrade to anon. Log a FIXED
    // code only (never the raw error message — D1/driver internals are
    // sensitive-to-observability and could leak into `wrangler tail`).
    console.error("auth: identity resolution failed (code=IDENTITY_LOOKUP_ERROR)");
  }

  c.set("identity", null);
  await next();
};
