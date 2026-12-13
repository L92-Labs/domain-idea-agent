/**
 * M3 identity primitives (spec §5; reference pattern ../clerk).
 *
 * Key format: `sk_live_` + 32 lowercase hex chars (16 bytes / 128 bits of
 * entropy from crypto.getRandomValues). The raw key is shown to the operator
 * ONCE at issuance and is NEVER persisted — only its sha256 hex digest and a
 * 24-char hash-prefix are stored in D1 (`users.api_key_hash`,
 * `users.api_key_prefix`).
 *
 * Why a hash-PREFIX (not a raw-key prefix): storing 24 of the 32 hex chars of
 * the RAW secret would leak 96 of its 128 entropy bits to anyone who reads the
 * DB, defeating the hash. A prefix of the sha256 digest is non-reversible and
 * safe to store, display, and index. See migration 0002.
 *
 * Verification flow (consumed by apps/api/src/middleware/auth.ts):
 *   1. parseBearerToken() — reject anything that is not `Bearer sk_live_<32hex>`.
 *   2. hashApiKey() — sha256hex of the raw token.
 *   3. D1 lookup by api_key_hash (UNIQUE index — apps/api/src/core/db.ts).
 *   4. constantTimeEqual(providedHash, storedHash) — defense-in-depth compare
 *      so the path stays oracle-free even if the lookup strategy changes later.
 *
 * Runtime portability: uses ONLY Web Crypto globals (crypto.getRandomValues,
 * crypto.subtle.digest) plus TextEncoder, all available in the Workers runtime
 * AND in Node >=20. That is what lets the offline admin CLI
 * (apps/api/scripts/issue-api-key.ts) import this module unchanged. No new
 * dependency (§14 minimal-deps) — node:crypto is intentionally avoided.
 */

/** Literal prefix that identifies a live (production) Domain Idea Agent key. */
export const API_KEY_SCHEME = "sk_live_";
/** Bytes of entropy in the secret portion (16 bytes → 32 hex chars). */
const SECRET_BYTES = 16;
/** Hex length of the secret portion of the raw key. */
export const SECRET_HEX_LEN = SECRET_BYTES * 2;
/** Length of the storable hash-prefix (24 hex chars of the sha256 digest). */
export const HASH_PREFIX_LEN = 24;

/**
 * A raw live key matches `sk_live_` + exactly 32 lowercase hex chars.
 * Anchored and lowercased so a trailing `=` or uppercase leak fails closed.
 */
const API_KEY_REGEX = new RegExp(`^${API_KEY_SCHEME}[0-9a-f]{${SECRET_HEX_LEN}}$`);

/** Pure material produced at issuance; `rawKey` is shown once, never stored. */
export interface ApiKeyMaterial {
  /** `sk_live_<32hex>` — the bearer token. NEVER persisted. */
  readonly rawKey: string;
  /** sha256hex(rawKey) — persisted in `users.api_key_hash`. */
  readonly keyHash: string;
  /** First {@link HASH_PREFIX_LEN} hex chars of `keyHash` — persisted in `users.api_key_prefix`. */
  readonly keyPrefix: string;
}

/**
 * Generate a fresh live key + its storable hash + prefix. Pure apart from CSPRNG
 * + sha256; no IO, no logging. The caller (issuance CLI / admin route) is
 * responsible for emitting `rawKey` exactly once.
 */
export async function generateApiKey(): Promise<ApiKeyMaterial> {
  const bytes = new Uint8Array(SECRET_BYTES);
  crypto.getRandomValues(bytes);
  const hex = bytesToHex(bytes);
  const rawKey = `${API_KEY_SCHEME}${hex}`;
  const keyHash = await hashApiKey(rawKey);
  return { rawKey, keyHash, keyPrefix: apiKeyPrefix(keyHash) };
}

/** sha256 hex digest of the raw key (lowercase, 64 chars). */
export async function hashApiKey(rawKey: string): Promise<string> {
  const data = new TextEncoder().encode(rawKey);
  const buf = await crypto.subtle.digest("SHA-256", data);
  return bytesToHex(new Uint8Array(buf));
}

/** First {@link HASH_PREFIX_LEN} hex chars of a sha256 hash. Safe to store/display. */
export function apiKeyPrefix(keyHash: string): string {
  return keyHash.slice(0, HASH_PREFIX_LEN);
}

/**
 * Pull the raw token out of an `Authorization: Bearer <token>` header value.
 * Returns null for any shape we do not accept (missing, wrong scheme, malformed
 * token) — the auth middleware treats null as anonymous rather than failing,
 * so this function never distinguishes "absent" from "malformed" to the caller.
 */
export function parseBearerToken(authHeader: string | undefined | null): string | null {
  if (!authHeader) return null;
  const trimmed = authHeader.trim();
  const space = trimmed.indexOf(" ");
  if (space < 0) return null;
  if (trimmed.slice(0, space).toLowerCase() !== "bearer") return null;
  const token = trimmed.slice(space + 1).trim();
  return API_KEY_REGEX.test(token) ? token : null;
}

/**
 * Constant-time string equality. Iterates over the full length on every call
 * so wall-clock timing does not leak where the first differing byte sits.
 *
 * Length-mismatch returns immediately: hex sha256 digests are a fixed 64 chars
 * (a different length is a bug, not a secret), and short-circuiting on length
 * does not leak information about the secret itself.
 *
 * This is NOT a substitute for the D1 UNIQUE-index lookup — it is belt-and-
 * suspenders so the comparison step stays oracle-free if the lookup strategy
 * ever changes to a non-indexed scan.
 */
export function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

/** Lowercase hex of a byte array (no `Buffer` — portable to Workers). */
function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i]!.toString(16).padStart(2, "0");
  }
  return out;
}
