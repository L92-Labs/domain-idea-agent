/**
 * T3 — per-source circuit breakers for the hybrid availability provider.
 *
 * An isolate-local breaker tracks consecutive failures per upstream source
 * (RDAP / Registrar / registry WHOIS). When a source misbehaves (429 bursts,
 * timeouts, 5xx storms), the breaker OPENS and the hybrid provider skips it
 * for a cooldown window instead of paying the latency of a doomed call on
 * every request. After the cooldown, ONE half-open probe is allowed through;
 * success closes the breaker, failure reopens it with the same cooldown.
 *
 * Deliberately in-memory (per-isolate), NOT KV: breakers need sub-ms reads on
 * the hot path, and cross-isolate consistency would add a KV round-trip plus
 * eventual-consistency races for little gain — N isolates simply open N
 * independent breakers, which converges on the same skip behavior. Emitting a
 * `breaker` metric on every state change makes the aggregate visible in tail
 * and Analytics Engine.
 */

export type BreakerState = "closed" | "open" | "half-open";

export interface BreakerOptions {
  /** Consecutive failures before opening. Default 3. */
  threshold?: number;
  /** Open → half-open cooldown. Default 30s. */
  cooldownMs?: number;
  /** Failure-window reset: successes needed to re-arm after a partial failure. */
  successResetCount?: number;
}

export class CircuitBreaker {
  private readonly threshold: number;
  private readonly cooldownMs: number;
  private readonly successResetCount: number;
  private failures = 0;
  private successes = 0;
  private openedAt: number | null = null;
  private probeAllowed = false;
  private _state: BreakerState = "closed";

  constructor(
    private readonly onTransition?: (state: BreakerState) => void,
    opts: BreakerOptions = {},
    private readonly now: () => number = Date.now,
  ) {
    this.threshold = opts.threshold ?? 3;
    this.cooldownMs = opts.cooldownMs ?? 30_000;
    this.successResetCount = opts.successResetCount ?? 2;
  }

  get state(): BreakerState {
    return this._state;
  }

  /**
   * Whether a call may proceed right now. `open` flips to `half-open` once the
   * cooldown elapses and admits exactly one probe; further calls during the
   * half-open window are rejected so a recovering source isn't stampeded.
   */
  canPass(): boolean {
    if (this._state === "closed") return true;
    if (this._state === "open" && this.now() - (this.openedAt ?? 0) >= this.cooldownMs) {
      this.transition("half-open");
      this.probeAllowed = true;
    }
    if (this._state === "half-open" && this.probeAllowed) {
      this.probeAllowed = false; // consume the single probe — no stampede
      return true;
    }
    return false;
  }

  onSuccess(): void {
    this.failures = 0;
    if (this._state === "half-open") {
      this.probeAllowed = false;
      this.successes += 1;
      if (this.successes >= this.successResetCount) {
        this.successes = 0;
        this.transition("closed");
      }
      return;
    }
    this.successes = 0;
  }

  onFailure(): void {
    this.successes = 0;
    this.probeAllowed = false;
    this.failures += 1;
    if (this._state === "half-open" || this.failures >= this.threshold) {
      this.openedAt = this.now();
      this.transition("open");
    }
  }

  private transition(state: BreakerState): void {
    if (this._state === state) return;
    this._state = state;
    try {
      this.onTransition?.(state);
    } catch {
      // A metric hook must never break the breaker.
    }
  }
}
