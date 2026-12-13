import type { Env } from "../index.ts";
import { getProvider } from "../core/availability/index.ts";
import {
  listWatchingForCron,
  markWatchlistAvailableNotified,
  touchWatchlistChecked,
  getUserById,
} from "../core/db.ts";
import { getEmailProvider } from "../core/email/index.ts";
import { emitMetric } from "../lib/metrics.ts";

/**
 * M3.6 6h cron sweep (spec §5, §11).
 *
 * Walks every `watching` watchlist row, re-checks its domain's availability via
 * the same hybrid provider the HTTP routes use, and on a transition (taken→
 * available, OR already-available) delivers an email notification and persists
 * the new status. Idempotency is layered:
 *
 *   1. SQL status gate — markWatchlistAvailableNotified's `WHERE status =
 *      'watching'` clause means the UPDATE is a no-op if the row already moved.
 *      That is the binding "do not double-notify" guarantee; a duplicate cron
 *      invocation in the same window cannot deliver a second notification.
 *   2. Email messageId — `watch:{watchlistId}:{observedState}` lets Resend's
 *      own dedupe collapse a near-simultaneous double-send.
 *
 * BUDGET (binding): a cron run is HARD-CAPPED at `MAX_PER_RUN` rows AND a wall-
 * clock `RUN_TIMEOUT_MS`. Per-domain provider calls race a `PER_DOMAIN_TIMEOUT_MS`
 * deadline so a single slow WHOIS round-trip cannot starve the run. The cron
 * NEVER throws — a Resend outage, a fail-closed adapter, or a D1 error degrades
 * to "skip this run, retry in 6h" and leaves watchlists in `watching`.
 */

/** Per-run row cap. Bounds D1 + provider work even if the watchlist grows. */
const MAX_PER_RUN = 200;
/** Wall-clock budget for the whole run; aborts mid-iteration when exceeded. */
const RUN_TIMEOUT_MS = 25_000;
/** Per-domain provider call budget; failure → treat as unknown, leave row watching. */
const PER_DOMAIN_TIMEOUT_MS = 1_500;

/**
 * Default subject/body for the availability notification. Kept here (not in a
 * template file) because the copy is short and the message is plain-text only
 * (no HTML templating per §14 minimal-deps). Domain + email interpolated.
 */
function buildAvailabilityMessage(
  domain: string,
  registerUrl: string | null,
  expiresAt: string | null = null,
): { subject: string; text: string } {
  const subject = `${domain} is available to register`;
  const lines = [
    `Good news — ${domain} is now available to register.`,
    "",
    registerUrl
      ? `Register it here: ${registerUrl}`
      : `Search for "${domain}" at your preferred registrar to register it.`,
    "",
    // P3 — cite the recorded expiry when we tracked it (context for "why it
    // dropped now"). Dates are stored ISO; the first 10 chars are YYYY-MM-DD.
    expiresAt ? `(Registry expiry we were tracking: ${expiresAt.slice(0, 10)}.)` : "",
    "You're receiving this because you added this domain to your Domain Idea Agent watchlist.",
    "To stop watching, DELETE /api/watchlist/:id (no inbound email reply is processed).",
  ].filter(Boolean);
  return { subject, text: lines.join("\n") };
}

/**
 * Race a promise against a timeout. Resolves to `null` on timeout — the cron
 * treats a null as "provider inconclusive this run, leave the row watching".
 */
async function withTimeout<T>(p: Promise<T>, ms: number): Promise<T | null> {
  return Promise.race([
    p,
    new Promise<null>((resolve) => setTimeout(() => resolve(null), ms)),
  ]);
}

/**
 * Drive the 6h cron sweep. Idempotent (status gate + messageId dedupe), bounded
 * (MAX_PER_RUN + RUN_TIMEOUT_MS + PER_DOMAIN_TIMEOUT_MS), and never-throwing —
 * every error path degrades to "skip and retry next run". Emits:
 *   watch.checked   — per domain re-checked (count + transition)
 *   watch.notified  — per delivered notification (count = 1)
 *   watch.run       — once per run with totals + outcome
 */
export async function runWatchSweep(env: Env, now = Date.now): Promise<void> {
  const start = now();
  const runId = crypto.randomUUID();
  let checked = 0;
  let transitioned = 0;
  let delivered = 0;
  let skipped = 0;

  // Resolve the provider once per run; fail-closed on a misconfigured adapter
  // degrades to skip-this-run rather than crashing the cron.
  let email;
  try {
    email = getEmailProvider(env);
  } catch (err) {
    console.error("watch cron: email adapter unavailable; skipping run", (err as Error)?.message);
    emitMetric("watch.run", { runId, outcome: "email-misconfigured", checked, transitioned, delivered, skipped });
    return;
  }

  const provider = getProvider(env);
  let rows;
  try {
    rows = await listWatchingForCron(env.DB, MAX_PER_RUN);
  } catch (err) {
    console.error("watch cron: listWatchingForCron failed", (err as Error)?.message);
    emitMetric("watch.run", { runId, outcome: "d1-read-error", checked, transitioned, delivered, skipped });
    return;
  }

  for (const row of rows) {
    // Hard wall-clock guard: bail mid-iteration when the budget is exhausted.
    if (now() - start > RUN_TIMEOUT_MS) {
      console.error("watch cron: run timeout reached; deferring remaining rows");
      break;
    }

    // Re-check availability. A timeout, an exception, or a null `available`
    // all leave the row in `watching` for the next run.
    let availableNow: boolean | null = null;
    let registerUrl: string | null = null;
    let providerTimedOut = false;
    try {
      const fresh = await withTimeout(provider.check([row.domain]), PER_DOMAIN_TIMEOUT_MS);
      if (fresh && fresh.length > 0) {
        const r = fresh[0]!;
        availableNow = r.available;
        registerUrl = provider.registerUrl(r.domain);
      } else {
        // withTimeout returned null — provider either errored or blew through
        // the 1.5s budget. We can't tell which from the null alone, but the
        // null outcome is what the operator cares about (the row was skipped).
        providerTimedOut = true;
      }
    } catch {
      // Log only the watch id, never the domain (cross-user PII — an operator
      // reading tail over time would otherwise see every user's watched names).
      console.error("watch cron: provider.check failed", { watchId: row.id });
      providerTimedOut = true;
    }
    if (providerTimedOut) {
      // M3.8 — emit per-domain timeout/error so a chronically slow WHOIS round-
      // trip surfaces in the weekly tail rollup. We do NOT log the domain here
      // (kept on watch.checked for context); this is purely the timing signal.
      emitMetric("timeout", { source: "cron.provider" });
    }

    checked++;

    // Provider inconclusive (null) or still taken — touch last_checked_at and
    // move on. We do NOT notify on null: "we don't know" is not "available".
    if (availableNow !== true) {
      try {
        await touchWatchlistChecked(env.DB, { id: row.id, now_ms: now() });
      } catch (err) {
        console.error("watch cron: touchWatchlistChecked failed", row.id, (err as Error)?.message);
      }
      emitMetric("watch.checked", { runId, id: row.id, transition: availableNow === false ? "still-taken" : "unknown" });
      continue;
    }

    // Transition (taken→available, or first time we see available). Attempt
    // delivery; only persist `available_notified` on a real delivery so a
    // log-adapter or failed-send leaves the row `watching` for the next run.
    // We DO bump last_checked_at up-front (before the email attempt) so the
    // "oldest first" ordering stays fair regardless of delivery outcome —
    // a failed send should not starve other rows by leaving this one at the
    // front of the queue.
    try {
      await touchWatchlistChecked(env.DB, { id: row.id, now_ms: now() });
    } catch (err) {
      console.error("watch cron: touchWatchlistChecked failed (pre-send)", row.id, (err as Error)?.message);
    }

    const user = await getUserById(env.DB, row.user_id).catch(() => null);
    if (!user) {
      // Owner vanished (deleted account). Skip without notifying.
      skipped++;
      emitMetric("watch.checked", { runId, id: row.id, transition: "available-no-owner" });
      continue;
    }

    const { subject, text } = buildAvailabilityMessage(row.domain, registerUrl, row.expires_at);
    // From-address is operator-configured (decision #10: a Resend-verified
    // sender is required before any real send). Resend ships a sandbox
    // `onboarding@resend.dev` for testing, but production needs an env override.
    const from =
      env.EMAIL_FROM ?? "Domain Idea Agent <onboarding@resend.dev>";
    const result = await email.send({
      from,
      to: user.email,
      subject,
      text,
      // Resend-side dedupe key + our audit hook. Stable per transition.
      messageId: `watch:${row.id}:available`,
    }).catch((err: unknown) => {
      console.error("watch cron: email send threw", row.id, (err as Error)?.message);
      return { delivered: false, reason: "error" } as const;
    });

    emitMetric("watch.checked", {
      runId,
      id: row.id,
      transition: "available",
      emailReason: result.reason,
    });

    if (!result.delivered) {
      // Adapter declined (log) or upstream failed — leave row watching.
      continue;
    }

    // Persist the transition. The `WHERE status = 'watching'` clause is the
    // idempotency guard: a duplicate run cannot double-UPDATE.
    const moved = await markWatchlistAvailableNotified(env.DB, {
      id: row.id,
      now_ms: now(),
    }).catch(() => false);
    if (moved) {
      transitioned++;
      delivered++;
      emitMetric("watch.notified", { runId, id: row.id });
    }
  }

  emitMetric("watch.run", {
    runId,
    outcome: "complete",
    checked,
    transitioned,
    delivered,
    skipped,
    durationMs: now() - start,
  });
}
