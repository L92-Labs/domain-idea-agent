/**
 * P5 — email-capture access tier.
 *
 * Anonymous web traffic is quota-bounded by the per-IP suggest bucket. A user
 * who verifies their email (6-digit code, delivered via the §11 email adapter)
 * receives a higher free quota keyed to their account instead of their IP.
 *
 * Token design: stateless HMAC — `v1.<userId>.<expiryMs>.<hmacHex>` where
 * hmac = HMAC-SHA256(ACCESS_TOKEN_SECRET, `v1.userId.expiryMs`). No D1 read on
 * the hot path; a token is trusted iff the signature round-trips and the
 * expiry is in the future. Revocation = rotate the secret (all tokens die).
 *
 * Fail posture (§14): ACCESS_TOKEN_SECRET missing → the /api/access routes
 * return 503 SERVICE_MISCONFIGURED and the suggest/rewrite routes ignore the
 * header entirely (anonymous bucketing). The feature degrades to "off", never
 * to "insecure".
 */

const TOKEN_PREFIX = "v1";
/** 30 days — long enough to be invisible, short enough to self-expire. */
export const ACCESS_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export interface AccessIdentity {
  readonly userId: string;
}

function byteToHex(b: number): string {
  return b.toString(16).padStart(2, "0");
}

async function hmacHex(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(message));
  return [...new Uint8Array(sig)].map(byteToHex).join("");
}

/** Constant-time string compare (length-independent early exit is fine here —
 * both inputs are hex digests of fixed size). */
function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export async function signAccessToken(secret: string, userId: string): Promise<string> {
  const exp = Date.now() + ACCESS_TOKEN_TTL_MS;
  const body = `${TOKEN_PREFIX}.${userId}.${exp}`;
  const sig = await hmacHex(secret, body);
  return `${body}.${sig}`;
}

/** Verify an access token. Returns the identity or null (any failure). */
export async function verifyAccessToken(
  secret: string,
  token: string,
): Promise<AccessIdentity | null> {
  const parts = token.split(".");
  if (parts.length !== 4 || parts[0] !== TOKEN_PREFIX) return null;
  const [, userId, expRaw, sig] = parts as [string, string, string, string];
  const exp = Number(expRaw);
  if (!Number.isFinite(exp) || exp <= Date.now()) return null;
  const expected = await hmacHex(secret, `${TOKEN_PREFIX}.${userId}.${exp}`);
  if (!timingSafeEqual(sig, expected)) return null;
  return { userId };
}

/** 6-digit numeric code from the CSPRNG. Leading zeros preserved. */
export function mintAccessCode(): string {
  const buf = new Uint32Array(1);
  crypto.getRandomValues(buf);
  return String(buf[0]! % 1_000_000).padStart(6, "0");
}

/**
 * Constant-time code comparison. Unequal length (a malformed guess) exits
 * early — that leaks only "the guess had the wrong length", which the route's
 * 6-digit regex already asserts for legitimate codes.
 */
export function codeMatches(provided: string, stored: string): boolean {
  return timingSafeEqual(provided, stored);
}

/**
 * Basic email sanity (the email adapter rejects garbage; this keeps obvious
 * junk out of the users table). Deliberately loose — deliverability is the
 * provider's problem, injection is not possible via parameterized D1.
 */
export function isPlausibleEmail(email: string): boolean {
  return /^[^\s@]{1,64}@[^\s@]{1,255}\.[^\s@]{2,}$/.test(email);
}
