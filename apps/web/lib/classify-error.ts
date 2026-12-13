import { ApiError } from "@/lib/api";

/**
 * Classified error for the user-facing error surfaces. Mirrors the buckets
 * rendered by both the results-state state machine and the brand panel.
 *
 * Kinds:
 *   - `validation` — HTTP 4xx (other than 401/403/429): the brief/request is
 *     malformed. Manual retry only (the brief itself is the problem).
 *   - `rate-limit` — HTTP 429. Auto-retryable with backoff on the search
 *     surface; "slow down" copy on the brand surface.
 *   - `provider` — HTTP 5xx. Transient upstream outage; auto-retryable.
 *   - `forbidden` — HTTP 401/403. Used by the brand panel to render a distinct
 *     "free logos paused" message for /api/logo. The
 *     search surface treats these like validation (it never expects them, so
 *     the same "manual retry" copy applies).
 *   - `transport` — `fetch` threw before the response (network/CORS/DNS).
 *     Treated as a transient outage: auto-retryable on the search surface.
 *   - `unknown` — Non-ApiError with a message but no recognized status.
 */
export type ClassifiedError = {
  kind: "validation" | "rate-limit" | "provider" | "forbidden" | "transport" | "unknown";
  status: number;
  message: string;
};

/**
 * True when the free-logo daily budget is used up (429 FREE_BUDGET_EXHAUSTED).
 * The brand surface shows "resets at 00:00 UTC" copy instead of "slow down":
 * retrying sooner cannot help, and the caller did nothing wrong.
 */
export function isFreeBudgetExhausted(error: unknown): boolean {
  return error instanceof ApiError && error.status === 429 && error.code === "FREE_BUDGET_EXHAUSTED";
}

/**
 * True when this caller's OWN free daily allowance is used up (429
 * FREE_DAILY_LIMIT_REACHED — half the shared budget, per IP/key). Like the
 * shared-budget state it only relieves at 00:00 UTC, so the same
 * "try again after the reset" posture applies.
 */
export function isFreeDailyLimit(error: unknown): boolean {
  return error instanceof ApiError && error.status === 429 && error.code === "FREE_DAILY_LIMIT_REACHED";
}

/**
 * Classify a thrown error from the API client into a stable bucket the UI can
 * branch on without re-parsing the response. Never throws — any unrecognized
 * input becomes `transport` (best-effort, with the original message).
 */
export function classifyError(error: unknown): ClassifiedError {
  if (error instanceof ApiError) {
    if (error.status === 401 || error.status === 403) {
      return { kind: "forbidden", status: error.status, message: error.message };
    }
    if (error.status === 429) {
      return { kind: "rate-limit", status: 429, message: error.message };
    }
    if (error.status >= 500) {
      return { kind: "provider", status: error.status, message: error.message };
    }
    if (error.status >= 400) {
      return { kind: "validation", status: error.status, message: error.message };
    }
    return { kind: "unknown", status: error.status, message: error.message };
  }
  // Network/transport failure: fetch threw before the response. Treat like a
  // provider outage (transient, retryable) without an HTTP status.
  return {
    kind: "transport",
    status: 0,
    message: error instanceof Error ? error.message : "Network request failed.",
  };
}
