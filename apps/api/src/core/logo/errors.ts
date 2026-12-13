/**
 * Friendly error mapping for the logo surface (binding PHASE 1 §6).
 *
 * Raw upstream errors are useful to an OPERATOR watching `wrangler tail` but
 * hostile to an end user ("recraft timeout after 30000ms", "2021: Invalid User
 * Credentials"). This module maps a thrown error to a short, friendly,
 * retry-oriented message that is safe to render verbatim in the 503 body. The
 * RAW detail stays in the wrangler-tail log ONLY (the route logs it via
 * console.error before returning the friendly message).
 *
 * Mapping (case-insensitive substring on the error message):
 *   timeout                                   -> "Logo generation timed out; try again."
 *   502 / 503 / 504 / "network" / "fetch"     -> "The logo service is busy; try again in a moment."
 *   401 / 2021 / "auth" / "credentials"       -> "Logo service authentication failed (operator action required)."
 *   "empty" / "missing" / "unrecognized"      -> "The model returned an empty mark; try again."
 *   anything else                             -> "Logo generation failed; please try again."
 *
 * Note: a `LogoQualityError` (kind === "quality") is handled by the route's
 * retry path and never reaches this mapper on the FINAL attempt — but if the
 * retry also quality-fails, the route maps the leftover error via the generic
 * fallback so the user still sees a friendly message.
 */

export interface LogoErrorClassification {
  /** Stable code for metrics / structured logs (never shown to the user). */
  readonly kind:
    | "timeout"
    | "busy"
    | "auth"
    | "empty"
    | "quality"
    | "generic";
  /** Friendly, user-facing message (safe to render verbatim in a 503 body). */
  readonly message: string;
}

const TIMEOUT_MSG = "Logo generation timed out; try again.";
const BUSY_MSG = "The logo service is busy; try again in a moment.";
const AUTH_MSG = "Logo service authentication failed (operator action required).";
const EMPTY_MSG = "The model returned an empty mark; try again.";
const GENERIC_MSG = "Logo generation failed; please try again.";

/** Classify a (possibly undefined) error into a friendly message + kind. */
export function classifyLogoError(err: unknown): LogoErrorClassification {
  // A quality-gate miss surfaces its own message — distinct from "empty mark"
  // so an operator can tell a structurally-empty response apart from a
  // parsed-but-junk one in the metric stream.
  if (err !== null && typeof err === "object" && (err as { kind?: unknown }).kind === "quality") {
    return { kind: "quality", message: GENERIC_MSG };
  }
  const msg = (err as Error | undefined)?.message ?? "";
  const lower = msg.toLowerCase();
  if (/\btimeout\b|timed out/.test(lower)) {
    return { kind: "timeout", message: TIMEOUT_MSG };
  }
  // Upstream 502/503/504 or a generic network/fetch failure. Match the digit
  // forms AND the word forms so both "Error: 503" and "fetch failed" classify.
  if (/\b502\b|\b503\b|\b504\b|network|fetch|econnreset|socket|connection/.test(lower)) {
    return { kind: "busy", message: BUSY_MSG };
  }
  if (/\b401\b|\b2021\b|auth|credential|unauthorized|invalid user/.test(lower)) {
    return { kind: "auth", message: AUTH_MSG };
  }
  if (/empty|missing|unrecognized|no <svg>|<svg> element|response shape/.test(lower)) {
    return { kind: "empty", message: EMPTY_MSG };
  }
  return { kind: "generic", message: GENERIC_MSG };
}
