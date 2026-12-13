import { DurableObject } from "cloudflare:workers";

/**
 * Token-bucket rate limiter as a Durable Object (spec §10 / ADR-6).
 *
 * One DO instance (stub) per logical limiter (e.g. one per Worker). Each unique
 * `(action, key)` pair gets its own bucket inside the DO's transactional storage.
 * The bucket refills lazily on every `take()` up to `limit` over `windowSeconds`;
 * an `alarm()` runs periodic GC to drop stale buckets so storage doesn't grow
 * unbounded. The alarm is the canonical Cloudflare pattern for time-based DO work.
 *
 * Limits (spec §10):
 *   free/anon:  10 suggest/hour  + 100 check/hour
 *   api-key:    60 suggest/hour  + 1000 check/hour
 *
 * Keys are caller-chosen: IP for anonymous web traffic, API key for tiered clients.
 * The tier is read from D1 elsewhere (M3) and translated into (limit, windowSeconds)
 * at the call site — the DO itself stays agnostic.
 *
 * Wiring (DO NOT do here — see deliverable notes in the PR):
 *   - wrangler.jsonc: durable_objects binding RATE_LIMITER -> class RateLimiter
 *   - wrangler.jsonc: [[migrations]] new_sqlite_classes = ["RateLimiter"]
 *   - index.ts: export { RateLimiter } from "./do/rate-limiter.ts";
 */

/** Decision returned by `RateLimiter.take`. The route builds the HTTP 429. */
export interface RateLimitDecision {
  /** Whether the requested `cost` tokens were deducted. */
  readonly allowed: boolean;
  /** Whole tokens remaining in the bucket after this call (floor). */
  readonly remaining: number;
  /**
   * Seconds the caller should wait before retrying. `0` when allowed;
   * always `>= 1` when denied.
   */
  readonly retryAfter: number;
}

interface BucketState {
  /** Current token count (may be fractional between refills). */
  tokens: number;
  /** Epoch ms of the last lazy refill. */
  lastRefill: number;
}

/** How often the GC alarm runs. Independent of any single bucket's window. */
const GC_INTERVAL_MS = 60 * 60 * 1000;
/** Buckets untouched for this long are safe to delete (fully refilled long ago). */
const STALE_MS = 24 * 60 * 60 * 1000;

/**
 * `blockConcurrencyWhile` wrapper so the read-modify-write on a bucket is atomic
 * with respect to other inbound requests to the same DO instance.
 */
export class RateLimiter extends DurableObject {
  /** Fixed UTC-day budget, reserved (worst case) before paid calls. Integer cents. Refunds
   * happen only via releaseDailyBudget, for proven-unused quality-retry slots. */
  async reserveDailyBudget(costCents: number, capCents: number, seedCents = 0): Promise<boolean> {
    return (await this.reserveDailyBudgetForDay(costCents, capCents, seedCents)) !== null;
  }

  /**
   * Reserve and return the UTC day key the reservation was booked under (null
   * when denied). The day is fixed ONCE, inside the same call that books the
   * spend, so releaseDailyBudget settles exactly that day even across midnight.
   */
  async reserveDailyBudgetForDay(costCents: number, capCents: number, seedCents = 0, dayKey?: string): Promise<string | null> {
    if (!Number.isSafeInteger(costCents) || costCents <= 0 ||
        !Number.isSafeInteger(capCents) || capCents <= 0 ||
        !Number.isSafeInteger(seedCents) || seedCents < 0) {
      throw new Error("Daily budget requires positive integer cents.");
    }
    if (dayKey !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(dayKey)) {
      throw new Error("Pinned day must be a YYYY-MM-DD UTC key.");
    }
    const now = Date.now();
    // Callers that read a seed total for a SPECIFIC day (the logo pre-check)
    // pin the booking to that day, so a request crossing UTC midnight between
    // the read and this call cannot seed/book the wrong day's ledger.
    const day = dayKey ?? new Date(now).toISOString().slice(0, 10);
    const key = `daily:${day}`;
    const ok = await this.ctx.storage.transaction(async (txn) => {
      // `seedCents` initialises a day that has no ledger yet (e.g. spend
      // already recorded elsewhere before this ledger existed). Once the day
      // exists, this DO is authoritative and later seeds are ignored.
      const spent = (await txn.get<BucketState>(key))?.tokens ?? seedCents;
      if (spent + costCents > capCents) return false;
      await txn.put<BucketState>(key, { tokens: spent + costCents, lastRefill: now });
      if ((await txn.getAlarm()) === null) await txn.setAlarm(now + GC_INTERVAL_MS);
      return true;
    });
    return ok ? day : null;
  }

  /**
   * Return part of an earlier reservation on `day` (never below zero). Only
   * for spend PROVEN not to have happened (e.g. a quality retry that never
   * fired).
   */
  async releaseDailyBudget(day: string, cents: number): Promise<void> {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !Number.isSafeInteger(cents) || cents <= 0) {
      throw new Error("Release requires a day key and positive integer cents.");
    }
    const key = `daily:${day}`;
    await this.ctx.storage.transaction(async (txn) => {
      const state = await txn.get<BucketState>(key);
      if (!state) return;
      await txn.put<BucketState>(key, { tokens: Math.max(0, state.tokens - cents), lastRefill: Date.now() });
    });
  }

  /**
   * Read a day's current usage (tokens, i.e. reserved-minus-released cents;
   * today when no day is given). Read-only observability for tests + ops —
   * proves settle/release accounting without perturbing the ledger.
   */
  async dailyBudgetUsed(day?: string): Promise<number> {
    const key = `daily:${day ?? new Date().toISOString().slice(0, 10)}`;
    return (await this.ctx.storage.get<BucketState>(key))?.tokens ?? 0;
  }

  /**
   * Attempt to deduct `cost` tokens from the `(action, key)` bucket.
   *
   * Refills `limit` tokens per `windowSeconds` (continuous, not fixed-window):
   * between calls we add `(elapsedMs / windowMs) * limit` tokens, capped at
   * `limit`. On success we persist the new balance; on denial we persist the
   * refilled balance (so subsequent calls see correct credit) and report how
   * long until enough tokens accrue to retry.
   */
  async take(
    key: string,
    action: string,
    cost: number,
    limit: number,
    windowSeconds: number,
  ): Promise<RateLimitDecision> {
    if (cost <= 0 || limit <= 0 || windowSeconds <= 0) {
      throw new Error(
        `rate-limiter.take: cost, limit, and windowSeconds must be > 0 (got cost=${cost}, limit=${limit}, windowSeconds=${windowSeconds})`,
      );
    }
    // If a single request asks for more than the cap, it can never succeed —
    // fail fast with a generous retryAfter (one full window) rather than spinning.
    if (cost > limit) {
      return { allowed: false, remaining: 0, retryAfter: windowSeconds };
    }

    const storageKey = bucketKey(action, key);
    const windowMs = windowSeconds * 1000;
    const refillPerMs = limit / windowMs;

    return await this.ctx.blockConcurrencyWhile(async () => {
      const now = Date.now();
      const prev = await this.ctx.storage.get<BucketState>(storageKey);

      let tokens: number;
      if (prev === undefined) {
        // First request in this bucket starts fully filled.
        tokens = limit;
      } else {
        const elapsed = now - prev.lastRefill;
        tokens = Math.min(limit, prev.tokens + elapsed * refillPerMs);
      }

      // Make sure the GC alarm is armed (idempotent).
      if ((await this.ctx.storage.getAlarm()) === null) {
        await this.ctx.storage.setAlarm(now + GC_INTERVAL_MS);
      }

      if (tokens >= cost) {
        tokens -= cost;
        await this.ctx.storage.put<BucketState>(storageKey, {
          tokens,
          lastRefill: now,
        });
        return {
          allowed: true,
          remaining: Math.floor(tokens),
          retryAfter: 0,
        };
      }

      // Denied: persist the refilled (but unsufficient) balance and tell the
      // caller how long until `cost` tokens are available again.
      const deficit = cost - tokens;
      const retryAfter = Math.max(1, Math.ceil((deficit / refillPerMs) / 1000));
      await this.ctx.storage.put<BucketState>(storageKey, {
        tokens,
        lastRefill: now,
      });
      return { allowed: false, remaining: Math.floor(tokens), retryAfter };
    });
  }

  /**
   * Periodic GC: drop buckets that haven't been touched in `STALE_MS`. Re-arms
   * itself for the next pass. Also acts as the long-term drain so a transient
   * burst doesn't keep a bucket partially full forever after the caller leaves.
   */
  async alarm(): Promise<void> {
    const now = Date.now();
    const all = await this.ctx.storage.list<BucketState>();
    const stale: string[] = [];
    for (const [k, v] of all) {
      if (now - v.lastRefill > STALE_MS) stale.push(k);
    }
    if (stale.length > 0) {
      await Promise.all(stale.map((k) => this.ctx.storage.delete(k)));
    }
    await this.ctx.storage.setAlarm(now + GC_INTERVAL_MS);
  }
}

/** Build the storage key for a bucket. Exposed for tests; not part of the API. */
export function bucketKey(action: string, key: string): string {
  return `${action}:${key}`;
}
