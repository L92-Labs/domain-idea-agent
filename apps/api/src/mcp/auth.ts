import type { Env } from "../index.ts";
import {
  constantTimeEqual,
  hashApiKey,
  parseBearerToken,
} from "../core/identity.ts";
import { getUserByKeyHash } from "../core/db.ts";

/**
 * M3.1 — MCP transport auth (spec §5; IMPLEMENTATION_PLAN.md M3.1).
 *
 * MCP is an AUTHENTICATED surface: every /mcp request MUST carry a verified
 * `Authorization: Bearer sk_live_<32hex>` key, and anonymous callers are denied
 * at the transport (401) before the McpAgent DO runs. This is a STRONGER
 * contract than the HTTP /api/* surface, where authMiddleware is non-blocking
 * (a missing key downgrades to anon). The two intentionally differ:
 *
 *   - /api/*  — public web traffic has no key; anon must pass through. Identity
 *               only ELEVATES (rate buckets, Pro gating); it never gates entry.
 *   - /mcp    — there is no useful anonymous MCP behavior (every tool wraps an
 *               authenticated action — watchlists are owner-scoped, professional
 *               suggest is Pro-only). So anon is rejected outright.
 *
 * This helper reuses the EXACT same primitives as authMiddleware (parseBearerToken
 * → hashApiKey → D1 UNIQUE-index lookup → constantTimeEqual). We deliberately
 * keep the small duplication rather than refactor the well-tested HTTP
 * middleware: the failure semantics differ (401 vs silent-anon), so fusing them
 * would invite a future change to one path to silently break the other.
 *
 * Returns the resolved `{ userId, tier }` on success, or `null` when the caller
 * is anonymous (no key, malformed, or unknown). The gate turns `null` into 401.
 */

/** Resolved identity for a verified MCP caller. */
export interface McpIdentity {
  readonly userId: string;
  readonly tier: string;
}

/** 401 body returned to anonymous / unverified MCP callers. */
export const mcpUnauthorizedBody = {
  error: {
    code: "unauthorized",
    message: "MCP requires a verified API key (Authorization: Bearer sk_live_...).",
  },
} as const;

/**
 * Verify the Bearer key and resolve the caller. `null` = anonymous/unknown —
 * the /mcp gate rejects with 401. Never throws: a D1 lookup error degrades to
 * `null` (denied) rather than 500-ing, because an identity outage must not
 * expose the MCP surface as anon-usable.
 */
export async function resolveMcpIdentity(
  env: Env,
  authHeader: string | undefined | null,
): Promise<McpIdentity | null> {
  const token = parseBearerToken(authHeader);
  if (token === null) return null;

  try {
    const providedHash = await hashApiKey(token);
    const user = await getUserByKeyHash(env.DB, providedHash);
    if (user !== null && user.api_key_hash !== null) {
      // Defense-in-depth constant-time compare (the D1 lookup already matched
      // on the UNIQUE hash index). Mirrors authMiddleware exactly.
      if (constantTimeEqual(providedHash, user.api_key_hash)) {
        return { userId: user.id, tier: user.tier };
      }
    }
  } catch {
    // Fail CLOSED: a lookup error denies MCP rather than exposing it. The HTTP
    // API degrades the same error to anon-and-allowed; MCP inverts that because
    // anon-MCP is never a valid state. Log a FIXED code only — never the raw
    // error message (D1/driver internals are sensitive-to-observability and
    // /mcp is the more sensitive, authenticated, Pro-bearing surface).
    console.error("mcp auth: identity resolution failed (code=MCP_IDENTITY_LOOKUP_ERROR)");
  }
  return null;
}
