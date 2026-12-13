import { Hono } from "hono";
import { z } from "zod";
import type { Env } from "../index.ts";
import type { AppVariables } from "../middleware/auth.ts";
import { parseBody } from "../lib/validate.ts";
import { errorResponse } from "../lib/errors.ts";
import { verifyTurnstileToken } from "../lib/turnstile.ts";
import { getEmailProvider } from "../core/email/index.ts";
import { upsertAccessUser, attachApiKey, getUserById } from "../core/db.ts";
import { generateApiKey } from "../core/identity.ts";
import {
  codeMatches,
  isPlausibleEmail,
  mintAccessCode,
  signAccessToken,
} from "../core/access.ts";
import { emitMetric } from "../lib/metrics.ts";

/**
 * P5 — email-capture access tier.
 *
 *   POST /api/access/request  { email, turnstileToken? }
 *     → 204; sends a 6-digit code via the §11 email adapter (log in dev).
 *       KV `access-code:{email}` (10 min TTL, one-time use) + a 60s per-email
 *       resend throttle.
 *   POST /api/access/verify   { email, code }
 *     → { email, accessToken }; stateless HMAC token (30 d) presented as
 *       `x-access-token` on suggest/rewrite to draw from the elevated
 *       email-verified bucket instead of the anon IP bucket.
 *
 * Anti-enumeration: request ALWAYS returns 204 (even for a bogus email — the
 * send just fails silently in the waitUntil path; only a misconfigured
 * adapter 503s BEFORE anything else). No user data ever differs by existence.
 */
export const accessRoute = new Hono<{ Bindings: Env; Variables: AppVariables }>();

const CODE_TTL_SECONDS = 10 * 60;
const RESEND_THROTTLE_SECONDS = 60;
// Guessing bound: the verify route sits behind the 20/h access bucket, and a
// code is a 6-digit space with a 10-minute TTL — brute force is not viable.
// The code is also one-time-use (deleted on first successful verify).

const requestSchema = z.object({
  email: z.string().trim().toLowerCase().max(254),
  turnstileToken: z.string().optional(),
});

const verifySchema = z.object({
  email: z.string().trim().toLowerCase().max(254),
  code: z.string().trim().regex(/^\d{6}$/),
});

accessRoute.post("/api/access/request", async (c) => {
  const parsed = await parseBody(c, requestSchema);
  if (!parsed.ok) {
    return errorResponse(c, "VALIDATION_ERROR", parsed.error, 400);
  }
  const email = parsed.data.email;
  if (!isPlausibleEmail(email)) {
    return errorResponse(c, "VALIDATION_ERROR", "Enter a valid email address.", 400);
  }
  if (!c.env.ACCESS_TOKEN_SECRET) {
    return errorResponse(
      c,
      "SERVICE_MISCONFIGURED",
      "Email verification is not available right now.",
      503,
    );
  }

  // Turnstile when the widget is wired (mirror the suggest route's posture:
  // enforced in prod, skippable in local dev via the explicit escape hatch).
  const identity = c.get("identity");
  if (c.env.TURNSTILE_ENABLED !== "false" && !identity && c.env.TURNSTILE_SECRET) {
    const token = parsed.data.turnstileToken;
    const clientIp =
      c.req.header("cf-connecting-ip") ??
      c.req.header("x-forwarded-for")?.split(",")[0]?.trim();
    const verified = token
      ? await verifyTurnstileToken(token, c.env.TURNSTILE_SECRET, clientIp)
      : false;
    if (!verified) {
      return errorResponse(c, "TURNSTILE_FAILED", "Security check failed. Try again.", 403);
    }
  }

  // Per-email resend throttle — bounds email-spend per address (KV TTL trick:
  // write a marker with a short TTL; presence = throttled).
  const throttleKey = `access-throttle:${email}`;
  const throttled = await c.env.CACHE.get(throttleKey);
  if (throttled !== null) {
    return errorResponse(
      c,
      "RATE_LIMITED",
      "A code was just sent. Wait a minute before requesting another.",
      429,
    );
  }

  // Anti-enumeration: always 204 after this point.
  const code = mintAccessCode();
  await c.env.CACHE.put(`access-code:${email}`, code, {
    expirationTtl: CODE_TTL_SECONDS,
  });
  await c.env.CACHE.put(throttleKey, "1", { expirationTtl: RESEND_THROTTLE_SECONDS });

  const user = await upsertAccessUser(c.env.DB, email).catch(() => null);
  emitMetric("access.requested", { delivered: user !== null });

  // Send OUT-OF-BAND (waitUntil): the response is already 204 regardless.
  // Route-level tests run without an ExecutionContext — fall back to an
  // inline await there so the delivery still happens.
  const send = (async () => {
    try {
      const provider = getEmailProvider(c.env);
      await provider.send({
        to: email,
        from: c.env.EMAIL_FROM ?? "Domain Idea Agent <onboarding@resend.dev>",
        subject: "Your Domain Idea Agent verification code",
        text: `Your verification code is ${code}\n\nIt expires in 10 minutes. If you didn't request it, ignore this email.`,
      });
      emitMetric("access.sent", { provider: provider.name });
    } catch (e) {
      // Delivery failure is silent for the caller (anti-enumeration) but
      // logged for the operator.
      emitMetric("access.send_failed", { reason: (e as Error)?.message?.slice(0, 80) });
    }
  })();
  try {
    c.executionCtx.waitUntil(send);
  } catch {
    await send;
  }

  return c.body(null, 204);
});

accessRoute.post("/api/access/verify", async (c) => {
  const parsed = await parseBody(c, verifySchema);
  if (!parsed.ok) {
    return errorResponse(c, "VALIDATION_ERROR", parsed.error, 400);
  }
  const { email, code } = parsed.data;
  if (!c.env.ACCESS_TOKEN_SECRET) {
    return errorResponse(
      c,
      "SERVICE_MISCONFIGURED",
      "Email verification is not available right now.",
      503,
    );
  }

  const key = `access-code:${email}`;
  const stored = await c.env.CACHE.get(key);
  if (stored === null) {
    return errorResponse(
      c,
      "ACCESS_CODE_INVALID",
      "That code expired. Request a new one.",
      403,
    );
  }
  if (!codeMatches(code, stored)) {
    return errorResponse(c, "ACCESS_CODE_INVALID", "That code doesn't match.", 403);
  }

  // One-time use: delete the code so a replayed verify cannot mint tokens.
  await c.env.CACHE.delete(key);

  const user = await upsertAccessUser(c.env.DB, email);
  const accessToken = await signAccessToken(c.env.ACCESS_TOKEN_SECRET, user.id);
  emitMetric("access.verified", {});
  return c.json({ email, accessToken });
});

/**
 * P6 — self-serve API-key issuance for email-verified users (distribution).
 *
 *   POST /api/access/key   (x-access-token required)
 *     → { apiKey: "sk_live_<32hex>", keyPrefix, email }  — shown ONCE.
 *
 * Rationale: MCP distribution needs a zero-friction path from "verified my
 * email in the browser" to "my agent can call suggest_domains". This mints a
 * FREE-tier key bound to the SAME users row the access tier created — one
 * identity per email across web quota + API key. Pro elevation stays a manual
 * admin action (§14 unchanged).
 *
 * One-time semantics: attachApiKey only succeeds while `api_key_hash IS NULL`.
 * A lost key is NOT re-mintable here — the response is 409 `key_exists` with
 * the safe prefix, and rotation stays an admin-CLI action. Brute-force bound:
 * the HMAC access token IS the capability; the route sits in a 3/h/IP bucket.
 */
accessRoute.post("/api/access/key", async (c) => {
  const access = c.get("access");
  if (!access) {
    return errorResponse(
      c,
      "unauthorized",
      "Verify your email first (POST /api/access/request).",
      401,
    );
  }

  const user = await getUserById(c.env.DB, access.userId).catch(() => null);
  if (!user) {
    return errorResponse(c, "unauthorized", "Unknown access identity.", 401);
  }
  if (user.api_key_hash) {
    return errorResponse(
      c,
      "key_exists",
      `An API key is already bound to this account (prefix ${user.api_key_prefix}). Rotation is manual — contact the operator.`,
      409,
    );
  }

  const material = await generateApiKey();
  const attached = await attachApiKey(c.env.DB, {
    userId: user.id,
    keyHash: material.keyHash,
    keyPrefix: material.keyPrefix,
    nowMs: Date.now(),
  }).catch(() => false);
  if (!attached) {
    // Lost a concurrent race with another mint for the same account.
    return errorResponse(c, "key_exists", "A key was just issued for this account.", 409);
  }

  emitMetric("access.key_issued", { tier: user.tier });
  return c.json({
    apiKey: material.rawKey,
    keyPrefix: material.keyPrefix,
    email: user.email,
    tier: user.tier,
  });
});
