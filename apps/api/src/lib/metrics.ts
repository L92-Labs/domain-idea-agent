/**
 * Business-level structured logging for `wrangler tail` (M1.10).
 *
 * Goal: give a human a way to measure staging p50/p95 latency and cache
 * behavior WITHOUT pulling in any paid analytics (no Logpush, no Workers
 * Analytics Engine, no D1 query layer). Every metric is emitted as a single
 * line of JSON via `console.log`, which `wrangler tail` surfaces in real time.
 *
 * Why a single JSON line per metric:
 *   - `wrangler tail` shows one log entry per `console.log` call, so keeping
 *     each event on one line makes the tail output scannable.
 *   - Each event carries a stable `event` tag plus a `cloudflare-worker-metric:`
 *     prefix so a human can filter the live tail with a substring match.
 *   - The schema is intentionally small and additive (a `v` version field
 *     lets us evolve it without breaking tail parsers).
 *
 * Privacy: NEVER log the user's `idea` text or domain candidates. The `idea`
 * is potentially sensitive business intel; the `searchId` (already in the HTTP
 * response) is the stable join key for client-side traces.
 *
 * Cost guardrail (§14): this is `console.log` only — no new binding, no new
 * package, no paid service. Logs are observable via the always-on free
 * `wrangler tail` and disappear at the Workers log retention horizon.
 */

/** Stable prefix used by every emitted metric line. */
export const METRIC_PREFIX = "cloudflare-worker-metric:";

/** Schema version for the metric envelope. Bump when fields change shape. */
export const METRIC_VERSION = 1;

// ---- T2 — Workers Analytics Engine sink ------------------------------------
// The console envelope above stays the source of truth (greppable tail). When
// the METRICS binding exists, every metric ALSO lands as one Analytics Engine
// data point, so p50/p95 + cache hit-rate are SQL-queryable instead of
// tail-scraped. The sink is constant per isolate, so a module-level reference
// set once per fetch/scheduled invocation is safe.
//
// Data-point layout:
//   index  = event name (grep-equivalent, ≤96 bytes)
//   blob1  = event name (query convenience)
//   blob2  = JSON fields, truncated to the 5120-byte blob limit
//   double1 = durationMs when present (latency rollups via avg/percentile)
let metricsSink: AnalyticsEngineDataset | null = null;

/** Bind the (per-isolate, constant) Analytics Engine dataset. Pass null to disable. */
export function setMetricsSink(dataset: AnalyticsEngineDataset | null | undefined): void {
  metricsSink = dataset ?? null;
}

/** Fire-and-forget AED write. Never throws; never blocks the request. */
function writeToAnalyticsEngine(event: string, fields: Record<string, unknown>): void {
  if (!metricsSink) return;
  try {
    let json = "";
    try {
      json = JSON.stringify(fields);
    } catch {
      json = "{}";
    }
    const duration = fields.durationMs;
    metricsSink.writeDataPoint({
      indexes: [event.slice(0, 96)],
      blobs: [event.slice(0, 96), json.slice(0, 5120)],
      doubles: [typeof duration === "number" && Number.isFinite(duration) ? duration : 0],
    });
  } catch (e) {
    // AED write failures must never surface to callers.
    console.error("metric AED write failed", event, (e as Error)?.message);
  }
}

/**
 * Emit a structured metric event as a single JSON line on `console.log`.
 *
 * The shape is `{ prefix, v, event, ts, ...fields }`. The `prefix` and `event`
 * fields are stable so a human can grep the tail; everything in `fields` is
 * event-specific.
 *
 * This function is fire-and-forget and never throws — instrumentation MUST
 * NOT be able to fail a request. Any error inside is swallowed and logged to
 * `console.error` separately (still never thrown).
 */
export function emitMetric(event: string, fields: Record<string, unknown>): void {
  try {
    const line = JSON.stringify({
      prefix: METRIC_PREFIX,
      v: METRIC_VERSION,
      event,
      ts: new Date().toISOString(),
      ...fields,
    });
    console.log(line);
  } catch (e) {
    // Last-resort guard: never let a metric emission fail the request. Log
    // plainly so it still shows in tail but does not carry partial JSON.
    console.error("metric emission failed", event, (e as Error)?.message);
  }
  writeToAnalyticsEngine(event, fields);
}

/**
 * Simple stopwatch for measuring wall-clock durations in a request handler.
 *
 * Workers exposes `performance.now()` (and `Date.now()`); we wrap it so call
 * sites read as `const t = startTimer(); ...; t.elapsedMs()`. The object is
 * monotonic — `elapsedMs()` returns time since `startTimer()` was called and
 * can be read multiple times.
 *
 * Returned durations are rounded to the nearest millisecond: sub-ms precision
 * is noise for p50/p95 over the network, and rounding keeps the JSON tidy.
 */
export interface Timer {
  /** Milliseconds since this timer was started (rounded to the nearest ms). */
  elapsedMs(): number;
}

export function startTimer(now: () => number = () => performance.now()): Timer {
  const startedAt = now();
  return {
    elapsedMs() {
      return Math.round(now() - startedAt);
    },
  };
}
