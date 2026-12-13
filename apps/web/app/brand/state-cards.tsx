import { Clock, Lock, RefreshCw, ServerCrash } from "lucide-react";
import { classifyError } from "@/lib/classify-error";

/**
 * Shared terminal-state cards used across the brand panel: a generic
 * retry-able error card (rate-limit / provider), a "Pro required" forbidden
 * card (the 401/403 surface for /api/logo on anon callers), and the kit
 * skeleton placeholder shown while the LLM is authoring the kit.
 *
 * Phase 3 — each card is now icon-led (lucide) so the recovery posture is
 * readable at a glance: clock = slow down, server-crash = transient outage,
 * lock = Pro-gated. Icons are aria-hidden — the heading already names the
 * state for assistive tech, and the role (alert / status) carries the
 * announcement.
 */

export function ErrorCard({
  kind,
  error,
  onRetry,
  context,
}: {
  kind: "rate-limit" | "provider";
  error: unknown;
  onRetry: () => void;
  context: "logo" | "kit";
}) {
  const classified = classifyError(error);
  const isRateLimit = kind === "rate-limit";
  const headline = isRateLimit
    ? "Slow down — rate limit reached"
    : context === "kit"
      ? "Brand kit is temporarily unavailable"
      : "Logo generation hit a problem";
  const body = isRateLimit
    ? "You've generated several brands in a short window. Wait a moment and try again."
    : context === "kit"
      ? // 503 is the API's fail-closed signal that the LLM is unavailable;
        // surface it plainly. No generic-kit fallback per the product promise.
        classified.message || "The model could not produce a kit right now. Please try again."
      : classified.message ||
        "The model could not produce a mark right now. Please try again.";
  const Icon = isRateLimit ? Clock : ServerCrash;
  const iconClass = isRateLimit
    ? "state-icon state-icon-warning"
    : "state-icon state-icon-danger";

  return (
    <section
      className={`brand-section kit-error${isRateLimit ? " rate-limit" : ""}`}
      role="alert"
      aria-live="assertive"
    >
      <div className="kit-error-head">
        <span className={iconClass} aria-hidden="true">
          <Icon size={20} />
        </span>
        <h3 className="brand-section-title">{headline}</h3>
      </div>
      <p>{body}</p>
      <button className="ra-button" type="button" onClick={onRetry}>
        <RefreshCw size={14} aria-hidden="true" />
        Try again
      </button>
    </section>
  );
}

export function ForbiddenCard({
  title,
  error,
  onRetry,
}: {
  title: string;
  error: unknown;
  onRetry: () => void;
}) {
  const classified = classifyError(error);
  return (
    <section className="brand-section kit-forbidden" role="status">
      <div className="kit-error-head">
        <span className="state-icon state-icon-warning" aria-hidden="true">
          <Lock size={20} />
        </span>
        <h3 className="brand-section-title">{title}</h3>
      </div>
      <p>
        Free logo generation is temporarily paused (the shared daily budget is
        used up or the operator kill switch is on). Your strategy, colorways,
        typography, homepage copy, and brand guide are still available. Try
        again after 00:00 UTC.
      </p>
      {classified.message && (
        <p className="brand-error-detail">
          <span className="tabular">{classified.status}</span> · {classified.message}
        </p>
      )}
      <button className="ra-button" type="button" onClick={onRetry}>
        <RefreshCw size={14} aria-hidden="true" />
        I'm signed in — retry
      </button>
    </section>
  );
}

export function KitSkeleton() {
  return (
    <div className="kit-skeleton" aria-hidden="true">
      <div className="kit-skeleton-row swatch-row">
        <span className="sk-shimmer swatch" />
        <span className="sk-shimmer swatch" />
        <span className="sk-shimmer swatch" />
        <span className="sk-shimmer swatch" />
      </div>
      <span className="sk-line" />
      <span className="sk-line short" />
      <span className="sk-line" />
    </div>
  );
}
