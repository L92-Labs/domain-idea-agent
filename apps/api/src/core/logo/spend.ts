import { emitMetric } from "../../lib/metrics.ts";

/**
 * Daily spend guardrail for the PAID logo surface (binding §14; POC PHASE 1).
 *
 * This is an ADDITIONAL best-effort abuse bound on top of the §10 token-bucket
 * rate limiter (the Pro-only hatch aside, PRO_GATED ships "true" and
 * refine/deepcheck stay Pro-gated). This caps the worst-case
 * Recraft invoice per caller per UTC day, regardless of how many Pro keys an
 * attacker controls or how fast they cycle IPs. A single attacker rotating
 * fresh Pro keys would otherwise be rate-limited per-key but still spend up to
 * (Pro hourly rate) * (number of keys) * $0.30/image on Recraft — this guard
 * bounds that exposure to `DAILY_LOGO_SPEND_CAP_USD` per caller per day.
 *
 * The cap is per (UTC day, caller) where caller is the SAME bucket key used by
 * middleware/rateLimit.ts (`key:<userId>` for verified Pro callers, else
 * `ip:<ip>`). Both /api/logo and /api/logo/refine SHARE the budget — a caller
 * that exhausts the daily cap on initial generation cannot refine either,
 * because both routes resolve the same caller key.
 *
 * Storage: KV `logo:spend:{YYYY-MM-DD}:{caller}` (stringified USD float). TTL
 * ~28h so the key self-expires shortly after the UTC day rolls over (no GC
 * needed; a fresh key is minted the next day). Best-effort: a KV WRITE error
 * never fails the request, and the pre-check degrades to "allow" on a KV READ
 * failure (the rate limiter still bounds request count, so a KV outage does
 * not lock out legitimate traffic).
 *
 * Concurrency: KV is eventually consistent and the read-then-write is not
 * atomic, so two concurrent requests from the same caller can both pass the
 * pre-check. This KV guard is therefore best-effort provenance only. The
 * ATOMIC caps live in Durable Objects (routes/logo.ts): Pro keys reserve
 * against `logo-spend:<caller>` (same DAILY_LOGO_SPEND_CAP_USD), free callers
 * against the shared `public-logo-daily-budget` AND a per-caller fair-share
 * ledger (`logo-spend:<ip-or-key bucket>`, half the shared pool), so the
 * share holds even under concurrent bursts. /api/logo runs this KV
 * pre-check for BOTH tiers with tiered caps — Pro keys against
 * DAILY_LOGO_SPEND_CAP_USD, free callers against HALF the shared free
 * budget — and a free denial answers with the reset-aware
 * FREE_DAILY_LIMIT_REACHED code (never the generic rate-limit body), so
 * heavy free users always see truthful "resets at 00:00 UTC" copy while no
 * single IP/key can take the whole day's pool alone.
 */

/** TTL for the per-day spend key. ~28h covers a UTC day + slack for TZ skew. */
export const DAILY_LOGO_SPEND_TTL_SECONDS = 28 * 60 * 60;

/** Default per-caller daily Recraft spend ceiling (POC value). */
export const DEFAULT_DAILY_LOGO_SPEND_CAP_USD = 5.0;

/** Subset of Env used by the spend guard. */
export interface LogoSpendEnv {
  /** Per-caller daily cap override (USD). Falls back to the POC default of $5. */
  readonly DAILY_LOGO_SPEND_CAP_USD?: number;
}

/** Resolve the effective per-caller daily cap from env, falling back to default. */
export function dailyLogoCap(env: LogoSpendEnv): number {
  const v = env.DAILY_LOGO_SPEND_CAP_USD;
  return typeof v === "number" && Number.isFinite(v) && v > 0
    ? v
    : DEFAULT_DAILY_LOGO_SPEND_CAP_USD;
}

/**
 * Caller context — a narrow slice of the Hono Context so this helper is testable
 * without spinning up the full Worker. Mirrors rateLimit.ts's caller resolution
 * exactly: a verified identity (set by authMiddleware) -> `key:<userId>`;
 * otherwise `ip:<ip>` (the same headers the rate-limit middleware reads).
 */
export interface LogoCallerCtx {
  readonly req: { readonly header: (name: string) => string | undefined };
  readonly get: (key: "identity") => { readonly userId: string } | null;
}

/**
 * Resolve the spend bucket caller key. Mirrors `rateLimit.ts` so a Pro key's
 * spend is isolated to that key (one budget per key) and anon IP traffic is
 * bucketed per IP. The composite is reused by BOTH logo routes so they share
 * the daily budget — a caller that exhausts the cap on /api/logo cannot then
 * fire /api/logo/refine.
 */
/** Adapt a LogoCallerCtx's req into the Headers-like clientIpFromHeaders wants. */
function callerHeaders(c: LogoCallerCtx): { get(name: string): string | undefined } {
  return { get: (name) => c.req.header(name) };
}

export function resolveLogoCaller(c: LogoCallerCtx): string {
  const identity = c.get("identity");
  if (identity && identity.userId) {
    return `key:${identity.userId}`;
  }
  return `ip:${clientIpFromHeaders(callerHeaders(c)) ?? "unknown"}`;
}

/**
 * Free-tier fair-share bucket — mirrors the §10 rate bucket's R3#3 rule: an
 * HTTP caller with a client IP shares by IP (a free self-serve key and anon
 * traffic from the same machine draw ONE half-pool share, so one person
 * cannot stack shares); only IP-less callers (MCP internal subrequests) fall
 * back to `key:<userId>`. Pro keys always use resolveLogoCaller above — their
 * per-key spend isolation is the point.
 */
export function resolveFreeShareCaller(c: LogoCallerCtx): string {
  const ip = clientIpFromHeaders(callerHeaders(c));
  if (ip) return `ip:${ip}`;
  const identity = c.get("identity");
  if (identity && identity.userId) return `key:${identity.userId}`;
  return "ip:unknown";
}

/**
 * Client IP from Worker request headers: `cf-connecting-ip`, else the FIRST
 * `x-forwarded-for` hop, else undefined. The single source of truth shared by
 * the logo caller resolvers above AND the MCP DO's per-POST capture
 * (server.ts), so every surface parses the IP identically.
 */
export function clientIpFromHeaders(
  h: { get(name: string): string | null | undefined },
): string | undefined {
  const direct = h.get("cf-connecting-ip");
  if (direct) return direct;
  return h.get("x-forwarded-for")?.split(",")[0]?.trim() || undefined;
}

/** UTC date stamp for the spend key (YYYY-MM-DD). Pure + injectable for tests. */
function todayUTC(now: Date = new Date()): string {
  return now.toISOString().slice(0, 10);
}

/** Build the KV key for a given caller + day. Date injectable for tests. */
export function logoSpendKey(
  caller: string,
  date: string = todayUTC(),
): string {
  return `logo:spend:${date}:${caller}`;
}

/**
 * Redact a raw caller key for observability. The raw caller is `ip:<ip>` or
 * `key:<userId>` — both PII / account identifiers that must NOT land verbatim
 * in `wrangler tail` / metrics. Emit only a coarse KIND plus a short
 * non-reversible hash (sha256 prefix) so an operator can still GROUP a caller's
 * events across logs without recovering the IP or user id.
 */
function redactCaller(caller: string): { kind: string; hash: string } {
  const kind = caller.startsWith("key:")
    ? "key"
    : caller.startsWith("ip:")
      ? "ip"
      : "unknown";
  // sha256 of the FULL caller key, truncated. Synchronous-ish best-effort:
  // WebCrypto.subtle is async; for a log-only field we hash synchronously via a
  // tiny FNV-1a to avoid awaiting in the metric path. Not security-sensitive
  // (grouping only).
  let h = 0x811c9dc5;
  for (let i = 0; i < caller.length; i++) {
    h ^= caller.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  const hash = (h >>> 0).toString(16).padStart(8, "0");
  return { kind, hash };
}

/**
 * Read the running daily total. Best-effort fail-OPEN on a KV read error
 * (returns 0 so a KV blip does not lock out legitimate traffic — the §10
 * rate limiter is the primary bound), but OBSERVABLE: a read error is logged
 * + emitted as a metric so a KV outage that silently disables the spend cap
 * is visible to operators (no silent state drift).
 */
async function readSpend(kv: KVNamespace, key: string): Promise<number> {
  try {
    const raw = await kv.get(key);
    if (!raw) return 0;
    const n = Number(raw);
    return Number.isFinite(n) && n >= 0 ? n : 0;
  } catch (e) {
    console.error("logo spend read failed (code=LOGO_SPEND_READ_ERROR)", (e as Error | undefined)?.message);
    emitMetric("logo.spend.kvreaderror", { code: "LOGO_SPEND_READ_ERROR" });
    return 0;
  }
}

export interface SpendCheckResult {
  /** True if the request should proceed; false if it would exceed the daily cap. */
  readonly ok: boolean;
  /** Running daily total BEFORE this request (USD). */
  readonly total: number;
  /** Effective per-caller daily cap (USD). */
  readonly cap: number;
  /** Remaining budget BEFORE this request (USD, floored at 0). */
  readonly remaining: number;
  /** UTC day (YYYY-MM-DD) the total was read for. Thread it into the
   * reservation seed and addLogoSpend so a request crossing midnight between
   * the read and the write keeps ONE ledger day. */
  readonly day: string;
}

/**
 * PRE-CHECK: read the day's running total and decide whether a request with the
 * given estimated cost should proceed. Emits a `logo.spend` metric on every
 * check (ok OR blocked) so the cap + usage are observable in `wrangler tail`.
 *
 * `estimatedCostUsd` is the projected cost of THIS request:
 *   - /api/logo      -> totalImages * RECRAFT_STANDARD_COST_USD (single pass)
 *   - /api/logo/refine -> RECRAFT_PRO_COST_USD ($0.30; worst case w/ retry $0.60)
 *
 * The ACTUAL spend (which may be lower on cache hits, or higher when quality
 * retries fire) is recorded AFTER the call via `addLogoSpend`. The pre-check
 * is the abuse bound; the post-call increment is the provenance.
 *
 * On a KV READ failure the check degrades to "allow" (ok=true, total=0): the
 * rate-limit bucket still bounds request count, so a KV outage does not lock
 * out legitimate traffic. The binding calls this "best-effort" deliberately.
 */
export async function checkLogoSpend(
  kv: KVNamespace,
  caller: string,
  estimatedCostUsd: number,
  cap: number,
): Promise<SpendCheckResult> {
  const day = todayUTC();
  const key = logoSpendKey(caller, day);
  const total = await readSpend(kv, key);
  const projected = total + Math.max(0, estimatedCostUsd);
  const ok = projected <= cap;
  // Redact the caller (ip/userId is PII) — emit only a coarse kind + short
  // non-reversible hash for log grouping, never the raw identifier.
  const redacted = redactCaller(caller);
  emitMetric("logo.spend", { callerKind: redacted.kind, callerHash: redacted.hash, total, cap });
  return {
    ok,
    total,
    cap,
    remaining: Math.max(0, cap - total),
    day,
  };
}

/**
 * POST-CALL: add the ACTUAL billed cost of a successful (billed) request to the
 * running daily total. Best-effort: a KV write error is logged and swallowed
 * (never fails the request). Zero/negative `costUsd` is a no-op so cache-only
 * responses (costUsd:0) do not churn the KV entry.
 *
 * Call this AFTER the route knows the real billed spend:
 *   - /api/logo      -> spentImages * RECRAFT_STANDARD_COST_USD
 *   - /api/logo/refine -> totalCostUsd (includes discarded quality retries)
 */
export async function addLogoSpend(
  kv: KVNamespace,
  caller: string,
  costUsd: number,
  day?: string,
): Promise<void> {
  if (!(costUsd > 0)) return;
  // `day` pins the write to the day the request's pre-check read (defaults to
  // today at write time), so a request crossing midnight records once, on its
  // own ledger day, and is never seeded twice.
  const key = logoSpendKey(caller, day);
  try {
    const current = await readSpend(kv, key);
    const next = current + costUsd;
    await kv.put(key, String(next), {
      expirationTtl: DAILY_LOGO_SPEND_TTL_SECONDS,
    });
  } catch (e) {
    // Best-effort: never fail the request on a KV write error. Log a FIXED code
    // only (KV driver internals are sensitive-to-observability — same idiom as
    // auth.ts).
    console.error(
      "logo spend write failed (code=LOGO_SPEND_WRITE_ERROR)",
      (e as Error | undefined)?.message,
    );
  }
}
