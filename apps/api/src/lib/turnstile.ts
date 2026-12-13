/**
 * Cloudflare Turnstile server-side verification (spec §10 / M2).
 *
 * The browser obtains a token from the Turnstile widget and POSTs it to our
 * API. We verify it here with our secret key before trusting the request.
 *
 * Env binding: `TURNSTILE_SECRET` (see apps/api/src/index.ts). The Clerk sibling
 * pattern uses `TURNSTILE_SECRET_KEY`; this project standardized on the shorter
 * name — the secret comes in as an argument so callers decide where to read it.
 *
 * Fail closed: any network error, non-OK status, or malformed payload resolves
 * to `false`. Never let a Turnstile outage silently admit traffic.
 */

const TURNSTILE_SITEVERIFY_URL =
  "https://challenges.cloudflare.com/turnstile/v0/siteverify";

interface TurnstileVerifyResponse {
  /** Cloudflare's verdict. */
  success: boolean;
  /** List of human-readable error codes when success is false. */
  "error-codes"?: readonly string[];
  /** ISO timestamp of the challenge. */
  challenge_ts?: string;
  /** The hostname the widget was served from. */
  hostname?: string;
  /** The action set in the widget, if any. */
  action?: string;
  /** Whether an `action` (cdata) was validated. */
  metadata?: Record<string, unknown>;
}

/**
 * Verify a Turnstile token server-side.
 *
 * @param token  The Turnstile response token from the client (`cf-turnstile-response`).
 * @param secret The site secret key (`env.TURNSTILE_SECRET`).
 * @param ip     Optional end-user IP, forwarded to Cloudflare for fraud scoring.
 * @returns `true` iff Cloudflare reports `success === true`. `false` otherwise.
 */
export async function verifyTurnstileToken(
  token: string,
  secret: string,
  ip?: string,
): Promise<boolean> {
  // Empty tokens should never even reach a network call.
  if (!token || !secret) return false;

  const body = new URLSearchParams();
  body.set("secret", secret);
  body.set("response", token);
  if (ip !== undefined && ip.length > 0) body.set("remoteip", ip);

  let res: Response;
  try {
    res = await fetch(TURNSTILE_SITEVERIFY_URL, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body,
    });
  } catch {
    // Network failure / Workers runtime error — fail closed.
    return false;
  }

  if (!res.ok) return false;

  let payload: TurnstileVerifyResponse;
  try {
    payload = (await res.json()) as TurnstileVerifyResponse;
  } catch {
    return false;
  }

  return payload.success === true;
}
