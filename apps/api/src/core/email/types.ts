/**
 * M3.7 email adapter contract (spec §11, §14; reference pattern ../clerk).
 *
 * External email (Resend) is reached ONLY through this interface — never inline
 * from a route or the cron handler. The dispatcher (./index.ts) selects an
 * implementation from the `EMAIL_ADAPTER` env var (`log` | `resend`); the same
 * code path is used by tests, local dev (the `log` adapter writes the message
 * to console instead of sending it), and production (the `resend` adapter).
 *
 * Why `EmailResult` (not void): the cron handler needs to know whether the
 * notification was actually delivered so it can decide whether to mark the row
 * `available_notified`. A `log` delivery is reported as `delivered: false` with
 * `reason: "log"` — meaning "do NOT persist the transition, the user did not
 * actually receive anything". That keeps staging/dev honest: a cron running with
 * `EMAIL_ADAPTER=log` will retry on every run instead of silently claiming it
 * notified a user.
 */

/** Minimal transactional message shape. Plain-text only — no HTML templating. */
export interface EmailMessage {
  /** Verified sender configured in Resend (e.g. "Domain Idea Agent <notify@…>"). */
  readonly from: string;
  /** Recipient address (the watch owner's email). */
  readonly to: string;
  /** Subject line. */
  readonly subject: string;
  /** Plain-text body. */
  readonly text: string;
  /**
   * Stable idempotency key (e.g. `watch:{watchlistId}:{observedState}`). Resend
   * dedupes on this for a short window; we ALSO guard at the D1 status layer
   * (markWatchlistAvailableNotified's `WHERE status='watching'` clause), so a
   * duplicate send is impossible even if the key collides.
   */
  readonly messageId?: string;
}

/** Outcome of a delivery attempt. The dispatcher never throws. */
export interface EmailResult {
  /** True iff an email was actually delivered to a real mailbox. */
  readonly delivered: boolean;
  /** Short machine-readable tag for the result (delivered | log | error). */
  readonly reason: string;
  /** Upstream id when delivered, otherwise undefined. */
  readonly upstreamId?: string;
}

/**
 * Anti-corruption layer (spec §14). Every email source — Resend today, a future
 * Workers Send Email binding, anything — is reached ONLY through this interface.
 */
export interface EmailProvider {
  /** Identifier for logging / healthz (matches the EMAIL_ADAPTER key). */
  readonly name: "log" | "resend" | "cf";
  /** Send a single transactional message. Never throws — return `reason: "error"`. */
  send(msg: EmailMessage): Promise<EmailResult>;
}
