import type { MiddlewareHandler } from "hono";
import type { Env } from "../index.ts";
import type { AppVariables } from "./auth.ts";
import { verifyAccessToken, type AccessIdentity } from "../core/access.ts";

/**
 * P5 — email-verified access identity (web quota elevation).
 *
 * Reads `x-access-token` (set by the web app from localStorage after the
 * email-code exchange), verifies the stateless HMAC, and stores
 * `c.get("access") = { userId } | null`. Like authMiddleware, resolution is
 * NON-BLOCKING: any failure (missing secret, bad/expired token) degrades to
 * null and the request proceeds on its normal (anon IP) bucket.
 *
 * This is deliberately separate from `identity` (Bearer API keys): access
 * tokens are a BROWSER convenience with a 30-day TTL, never a programmatic
 * credential — MCP/API-key surfaces are unaffected.
 */
export interface AccessVariables extends Record<string, unknown> {
  access: AccessIdentity | null;
}

export const accessMiddleware = (): MiddlewareHandler<{
  Bindings: Env;
  Variables: AppVariables & AccessVariables;
}> => async (c, next) => {
  const token = c.req.header("x-access-token");
  const secret = c.env.ACCESS_TOKEN_SECRET;
  if (token && secret) {
    try {
      c.set("access", await verifyAccessToken(secret, token));
    } catch {
      c.set("access", null);
    }
  } else {
    c.set("access", null);
  }
  await next();
};
