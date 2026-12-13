import { Hono } from "hono";
import {
  logoRefineRequestSchema,
  logoRequestSchema,
  type LogoBudget,
  type LogoCandidate,
  type LogoResponse,
} from "@domain-idea-agent/schemas";
import type { Env } from "../index.ts";
import type { AppEnv } from "../middleware/auth.ts";
import { freeLogoBudgetCents, isPro } from "../middleware/requirePro.ts";
import type { RateLimiter } from "../do/rate-limiter.ts";
import { parseBody } from "../lib/validate.ts";
import { errorResponse } from "../lib/errors.ts";
import { emitMetric, startTimer } from "../lib/metrics.ts";
import { sha256Hex } from "../core/cache.ts";
import {
  buildLogoConcepts,
  getLogoAdapter,
  LogoQualityError,
  RECRAFT_PRO_COST_USD,
  RECRAFT_STANDARD_COST_USD,
  type LogoInput,
  type LogoModelId,
  type LogoRefineInput,
  type LogoResult,
  type LogoStyle,
} from "../core/logo/index.ts";
import { classifyLogoError } from "../core/logo/errors.ts";
import {
  logoCacheKey,
  readLogo,
  writeLogo,
} from "../core/logo/cache.ts";
import {
  addLogoSpend,
  checkLogoSpend,
  dailyLogoCap,
  resolveLogoCaller,
  resolveFreeShareCaller,
} from "../core/logo/spend.ts";

/**
 * Logo routes (binding: Notion "Logo Model Benchmark & Identity Spec — Jul 19,
 * 2026"; §14 + ADR-9; PHASE 1 quality + control rewrite).
 *
 *   POST /api/logo        -> concept-driven initial generation (Standard models)
 *   POST /api/logo/refine -> Pro refinement of a SELECTED mark ($0.30, opt-in)
 *
 * Both are rate-limited in app.ts. Initial generation is free (bounded by the
 * shared FREE_LOGO_DAILY_BUDGET_CENTS daily budget); refinement remains Pro-only.
 *
 * ── POST /api/logo ─────────────────────────────────────────────────────────
 * req: logoRequestSchema (name + optional brief/palette/models/perModel/size/
 *      concepts/style/concept)
 * res: logoResponseSchema ({ name, candidates[], budget })
 *
 * PARALLEL CONCEPT GENERATION: the N concepts from `buildLogoConcepts` are
 * fired CONCURRENTLY (Promise.allSettled) instead of sequentially — this cuts
 * the ~42s sequential budget (3 x ~14s) to ~14s. One concept failing does NOT
 * nuke the batch: successes are collected; a 503 surfaces ONLY when ALL fail.
 *
 * PER-CONCEPT MODE: when `concept` is set (a label OR a 0-based index), the
 * route generates ONLY that one direction -> exactly 1 candidate. Default
 * (unset) = all `concepts` directions, in parallel. Enables progressive UI +
 * regen-one.
 *
 * STYLE + CONCEPT COUNT: `style` (minimal|playful|techy|editorial) is threaded
 * into every concept's prompt; `concepts` (1..6, default 3) bounds the number
 * of distinct directions. Total images are capped at min(concepts, 6).
 *
 * QUALITY GATE + RETRY: after the adapter returns an SVG, a cheap heuristic
 * rejects obvious junk (<2 shape elements, or no concrete fill/stroke) and
 * RETRIES ONCE on that concept. The retry is allowed ONLY on a quality miss
 * (`LogoQualityError`) — never on an ambiguous network/timeout/auth failure
 * (binding §14 no-auto-retry on ambiguous errors).
 *
 * FRIENDLY ERRORS: when every concept fails, the route maps the leftover error
 * to a short, user-facing 503 message (see core/logo/errors.ts). The RAW
 * upstream detail is logged via console.error for wrangler tail ONLY; it never
 * appears in the response body.
 *
 * ── POST /api/logo/refine ──────────────────────────────────────────────────
 * req: logoRefineRequestSchema ({ name, markSvg, palette?, brief?, size? })
 * res: logoResponseSchema (one candidate, concept label "Refined")
 *
 * Pro model ($0.30) is REFINEMENT-ONLY (binding policy): never used for initial
 * generation. The user opts in by clicking Refine on a selected mark. Pro is
 * asked to rebalance/refine the mark and apply the brand-kit palette. Cached by
 * sha(model|prompt|size|palette|markSvg) via the cache `salt`.
 */
/**
 * Pro keys only: atomically reserve `cents` against the key's daily Recraft cap
 * (DAILY_LOGO_SPEND_CAP_USD, default $5) in a per-key Durable Object. The KV
 * guard alone is non-atomic, so a Pro key (200/h) bursting concurrent uncached
 * requests could all read the same pre-spend total. Free callers are already
 * bounded atomically by the shared free budget. Returns the UTC day the
 * reservation fits under the cap. DO errors propagate (fail closed) before any
 * paid call.
 */
function proSpendStub(c: { env: Env }, caller: string): DurableObjectStub<RateLimiter> {
  return c.env.RATE_LIMITER.get(
    c.env.RATE_LIMITER.idFromName(`logo-spend:${caller}`),
  ) as DurableObjectStub<RateLimiter>;
}

/** Returns the UTC day the reservation was booked under, or null at the cap. */
async function reserveProSpend(
  c: { env: Env },
  caller: string,
  cents: number,
  kvSpentUsd: number,
  day?: string,
): Promise<string | null> {
  // Seed a fresh day with the spend already recorded in KV for this caller
  // (rollout day: the KV guard predates this ledger), so the cap is not
  // granted twice. After the day's first reservation the DO is authoritative.
  // `day` pins BOTH the seed and the booking to the day the KV total was read
  // for — without it, a request crossing UTC midnight between the pre-check
  // and this call would seed the new day's ledger with yesterday's spend.
  const seed = Math.max(0, Math.ceil(kvSpentUsd * 100 - 1e-6));
  return proSpendStub(c, caller).reserveDailyBudgetForDay(
    cents,
    Math.round(dailyLogoCap(c.env) * 100),
    seed,
    day,
  );
}

function freeBudgetStub(c: { env: Env }): DurableObjectStub<RateLimiter> {
  return c.env.RATE_LIMITER.get(
    c.env.RATE_LIMITER.idFromName("public-logo-daily-budget"),
  ) as DurableObjectStub<RateLimiter>;
}

/**
 * Settle a daily reservation down to proven spend: return the reserved
 * quality-retry slot when only ONE attempt fired (so caps track real spend,
 * not the worst case). Best-effort AFTER the paid work: a failed release only
 * leaves a conservative over-reservation and never fails the response.
 */
async function settleReservation(
  stub: DurableObjectStub<RateLimiter>,
  day: string,
  unusedCents: number,
): Promise<void> {
  if (unusedCents <= 0) return;
  try {
    await stub.releaseDailyBudget(day, unusedCents);
  } catch (e) {
    console.error("logo daily-budget settle failed (code=LOGO_SPEND_SETTLE_ERROR)", (e as Error | undefined)?.message);
    emitMetric("logo.spend.settleerror", { code: "LOGO_SPEND_SETTLE_ERROR" });
  }
}

export const logoRoute = new Hono<AppEnv>();

/** Default binding ink (used to detect whether the caller overrode the palette). */
const DEFAULT_INK = "#18201d";

/** Hard cap on total candidate images per request (binding). */
const MAX_TOTAL_IMAGES = 6;

/** Recraft Pro model id used for the refine surface (refinement-only). */
const REFINE_MODEL = "recraftv4-1-pro-vector";

/** Shared 429 body — /api/logo + /api/logo/refine emit the same message. */
const DAILY_SPEND_EXCEEDED_BODY = {
  error: {
    code: "RATE_LIMITED",
    message: "Daily logo generation budget reached for this key/IP; try again tomorrow.",
  },
} as const;

/** Free-tier per-caller fair-share denial (429): this caller's own half of
 * the shared daily budget is used up. Reset-aware code + copy — never the
 * generic rate-limit body — so the studio can say "resets at 00:00 UTC"
 * for an all-day state. */
const FREE_CALLER_LIMIT_BODY = {
  error: {
    code: "FREE_DAILY_LIMIT_REACHED",
    message: "You've used your free logo allowance for today. It resets at 00:00 UTC.",
  },
} as const;

/** A free caller's own daily fair-share: HALF the shared free budget, never
 * LESS than one default request's worst case (48c), so any configured-open
 * budget (≥48c per R4) can still serve the default 3-concept request under
 * the fair-share — and never MORE than DAILY_LOGO_SPEND_CAP_USD, except that
 * the 48c floor WINS over a sub-default cap: a tiny DAILY_LOGO_SPEND_CAP_USD
 * still binds Pro keys exactly, but must not silently close the free tier
 * (which reports open) by making every default request unsharable.
 * 1000c + $5 cap → $5 (the historical per-caller default). Enforced
 * atomically in a per-caller DO ledger (logo-spend:<share bucket>). */
function freeCallerDailyCapUsd(env: Env): number {
  return Math.min(
    Math.max(freeLogoBudgetCents(env) / 200, 0.48),
    Math.max(dailyLogoCap(env), 0.48),
  );
}

logoRoute.post("/api/logo", async (c) => {
  const parsed = await parseBody(c, logoRequestSchema);
  if (!parsed.ok) return errorResponse(c, "VALIDATION_ERROR", parsed.error, 400);

  const req = parsed.data;
  const adapter = getLogoAdapter(c.env);

  // zod `.default(...)` on each of these fields guarantees they are defined at
  // runtime; the non-null assertions paper over TS's exactOptionalPropertyTypes
  // inference of the defaulted optionals (same idiom as routes/suggest.ts:153).
  const palette = req.palette!;
  const models = req.models!;
  const size = req.size!;
  const conceptsCount = req.concepts!;
  const style = req.style as LogoStyle | undefined;

  // PALETTE POLICY (identity spec): logos are generated MONOCHROME — a single
  // ink color — so the mark's FORM is strong without relying on color. Brand
  // color is applied LATER, deterministically, from the chosen palette. We
  // therefore always pass a single-color { ink } palette to Recraft unless the
  // caller EXPLICITLY opts into multi-color by setting forest/bg.
  const ink = palette.ink ?? DEFAULT_INK;
  const forest = palette.forest;
  const bg = palette.bg;
  const wantsMultiColor = typeof forest === "string" || typeof bg === "string";
  const forcedPalette = wantsMultiColor
    ? {
        ink,
        ...(forest ? { forest } : {}),
        ...(bg ? { bg } : {}),
      }
    : { ink };

  // Build N distinct, name-driven, color-free concepts (capped at
  // MAX_TOTAL_IMAGES so the binding spend ceiling is always honored).
  const allConcepts = buildLogoConcepts(req.name, req.brief, conceptsCount, style);
  const concepts = resolveConceptFilter(allConcepts, req.concept);
  const publicCaller = !isPro(c.get("identity"));
  const totalImages = Math.min(concepts.length, publicCaller ? 3 : MAX_TOTAL_IMAGES);
  const selected = concepts.slice(0, totalImages);
  // An unresolvable `concept` filter selects nothing. Keep the existing
  // contract (503 LOGO_GENERATION_FAILED, as before for Pro callers) but answer
  // BEFORE any spend/budget work: a 0-cent reservation would throw in the
  // budget DO and surface as a 500 for free callers.
  if (selected.length === 0) {
    return errorResponse(c, "LOGO_GENERATION_FAILED", "No logo concept matched that request.", 503);
  }

  // Probe the cache for every selected concept FIRST. Cached concepts cost
  // nothing, so every spend check/reservation below covers only the live
  // (cache-miss) concepts, and the probed SVG is handed to runConcept so the
  // reservation matches the live calls exactly (no second cache read).
  const plans = await Promise.all(selected.map(async (concept, i) => {
    const input = conceptInput(
      concept,
      (models[i % models.length] ?? models[0]!) as LogoModelId,
      size,
      forcedPalette,
    );
    const cacheKey = await logoCacheKey(input);
    return { concept, input, cacheKey, cachedSvg: await readLogo(c.env.CACHE, cacheKey) };
  }));
  const liveConcepts = plans.filter((p) => p.cachedSvg === null).length;

  // PHASE 1 daily-spend guard (binding §14). Pre-check the per-caller daily
  // Recraft cap BEFORE any live call. estimate = liveConcepts * $0.08 (single
  // pass; quality retries can push the ACTUAL spend higher, recorded after via
  // addLogoSpend). Best-effort + KV-backed; ADDITIONAL to the §10 rate limiter.
  // 429 (not 402/403) because the caller is being asked to slow down, not pay.
  const caller = resolveLogoCaller(c);
  // Free fair-share bucket: IP-keyed over HTTP even for free self-serve keys
  // (R3#3 alignment — one machine, one share); Pro keeps the per-key bucket.
  const shareCaller = publicCaller ? resolveFreeShareCaller(c) : caller;
  // Tiered per-caller KV pre-check (best-effort, binding §14): Pro keys are
  // capped at DAILY_LOGO_SPEND_CAP_USD; free callers at HALF the shared free
  // budget, so one person/IP cannot take the whole day's pool alone. A free
  // denial carries the reset-aware FREE_DAILY_LIMIT_REACHED code — never the
  // generic rate-limit body — so heavy free users always see truthful
  // "resets at 00:00 UTC" copy. The ATOMIC bounds stay in the DOs: the
  // per-key ledger (Pro), the shared budget, and the per-caller fair-share
  // ledger (free) — this KV check is only the cheap early exit. ALL-CACHED
  // requests
  // (liveConcepts === 0) skip the pre-check entirely: they cost nothing, and
  // an over-cap caller can still re-fetch its cached marks — the refine
  // route's documented behavior.
  let spendSeed = 0;
  let freeShareSeedUsd = 0;
  let spendDay: string | undefined;
  if (liveConcepts > 0) {
    if (publicCaller) {
      const freeCheck = await checkLogoSpend(
        c.env.CACHE,
        shareCaller,
        liveConcepts * RECRAFT_STANDARD_COST_USD,
        freeCallerDailyCapUsd(c.env),
      );
      if (!freeCheck.ok) {
        return c.json(FREE_CALLER_LIMIT_BODY, 429);
      }
      spendDay = freeCheck.day;
      freeShareSeedUsd = freeCheck.total;
    } else {
      const spendCheck = await checkLogoSpend(
        c.env.CACHE,
        caller,
        liveConcepts * RECRAFT_STANDARD_COST_USD,
        dailyLogoCap(c.env),
      );
      if (!spendCheck.ok) {
        return c.json(DAILY_SPEND_EXCEEDED_BODY, 429);
      }
      spendSeed = spendCheck.total;
      spendDay = spendCheck.day;
    }
  }

  let proSpendDay: string | null = null;
  let freeSpendDay: string | null = null;
  let shareSpendDay: string | null = null;
  if (liveConcepts > 0) {
    // Pro keys: enforce the per-key daily cap ATOMICALLY (worst case 16c per
    // live concept incl. one quality retry).
    if (!publicCaller) {
      proSpendDay = await reserveProSpend(c, caller, liveConcepts * 16, spendSeed, spendDay);
      if (proSpendDay === null) return c.json(DAILY_SPEND_EXCEEDED_BODY, 429);
    }
    // Free tier: reserve the worst-case cost of the live concepts in the
    // budget shared across ALL IPs. Storage/RPC errors fail closed before any
    // paid call. Cap = FREE_LOGO_DAILY_BUDGET_CENTS ($10/day default) per UTC
    // day; the DO instance name is kept so the day's counter survives deploys.
    if (publicCaller) {
      freeSpendDay = await freeBudgetStub(c).reserveDailyBudgetForDay(
        liveConcepts * 16,
        freeLogoBudgetCents(c.env),
        0,
        // Pin the shared booking to the pre-check's day: a request crossing
        // midnight then charges, settles, and records on ONE day's pool
        // (matching the Pro per-key pin) instead of charging the new day
        // while recording on the old one.
        spendDay,
      );
      if (freeSpendDay === null) {
        return c.json({ error: { code: "FREE_BUDGET_EXHAUSTED", message:
          "Today's free logo budget is used up. It resets at 00:00 UTC." } }, 429);
      }
      // Fair-share ledger: the SAME atomic per-caller DO ledger Pro keys use
      // (disjoint key space — logo-spend:ip:* vs logo-spend:key:*), enforcing
      // HALF the shared pool per caller even under concurrent bursts (the KV
      // pre-check above is read-before-write). Ordered AFTER the shared
      // reservation; ANY denial — a null result OR a thrown RPC — RELEASES
      // the shared booking so a fair-share failure never consumes the pool
      // others draw from (the R8 phantom-charge lesson, ordering inverted).
      // Seeded from the KV share total for rollout-day continuity, like
      // reserveProSpend.
      const unreserveShared = async (): Promise<void> => {
        try {
          await freeBudgetStub(c).releaseDailyBudget(freeSpendDay as string, liveConcepts * 16);
        } catch (e) {
          // Best-effort: a failed release leaves a conservative phantom in
          // the SHARED pool that self-heals at the UTC reset — never a
          // per-caller lockout.
          console.error("logo shared-budget unreserve failed (code=LOGO_SPEND_RELEASE_ERROR)", (e as Error | undefined)?.message);
          emitMetric("logo.spend.releaseerror", { code: "LOGO_SPEND_RELEASE_ERROR" });
        }
      };
      try {
        shareSpendDay = await proSpendStub(c, shareCaller).reserveDailyBudgetForDay(
          liveConcepts * 16,
          Math.round(freeCallerDailyCapUsd(c.env) * 100),
          Math.max(0, Math.ceil(freeShareSeedUsd * 100 - 1e-6)),
          spendDay,
        );
      } catch (e) {
        // The fair-share RPC itself failed (storage/RPC error) AFTER the
        // shared booking succeeded: give the shared credits back BEFORE
        // failing closed, so a transient DO error cannot strand them until
        // the UTC reset (R16 P2). The error still propagates — no paid call
        // runs on an uncertain ledger.
        await unreserveShared();
        throw e;
      }
      if (shareSpendDay === null) {
        await unreserveShared();
        return c.json(FREE_CALLER_LIMIT_BODY, 429);
      }
    }
  }

  // Fire every concept CONCURRENTLY. Each task owns its live call (cache hits
  // were resolved above), quality-gate retry, and structured log/metric
  // emission — a single failure (after the one allowed quality retry) rejects
  // only THAT task.
  const tasks = plans.map((plan) =>
    runConcept({
      adapter,
      env: c.env,
      concept: plan.concept,
      input: plan.input,
      cacheKey: plan.cacheKey,
      cachedSvg: plan.cachedSvg,
    }),
  );
  const settled = await Promise.allSettled(tasks);

  // Collect fulfilled candidates in order; track the last failure for the 503
  // path. Dedupe by checksum (a duplicate of an earlier candidate is dropped
  // but still counts toward spend — matches the prior sequential semantics).
  const candidates: LogoCandidate[] = [];
  const seenChecksums = new Set<string>();
  let spentImages = 0;
  let failedCostUsd = 0;
  let singleAttemptConcepts = 0;
  let lastError: unknown;

  for (const result of settled) {
    if (result.status === "fulfilled") {
      const outcome = result.value;
      spentImages += outcome.spentImages;
      // A live concept that succeeded on its FIRST attempt provably never
      // fired the reserved quality retry (8c).
      if (outcome.spentImages === 1) singleAttemptConcepts += 1;
      // Dedupe by checksum happens here: a duplicate of an earlier candidate
      // is dropped from the grid but still counts toward spend.
      if (!seenChecksums.has(outcome.candidate.checksum)) {
        seenChecksums.add(outcome.candidate.checksum);
        candidates.push(outcome.candidate);
      }
    } else {
      lastError = result.reason;
      // A rejected concept's attempts were billed just the same (quality miss
      // + discarded retry): count the failure's recorded cost so the KV
      // provenance and the response total reconcile with the Recraft invoice
      // (the refine path already records failure.totalCostUsd).
      failedCostUsd += Math.max(
        0,
        (result.reason as Partial<LiveRunFailure> | undefined)?.totalCostUsd ?? 0,
      );
      // A concept that failed on its first attempt (liveCalls counts each
      // dispatched attempt, incremented before the call) never fired the retry.
      if ((result.reason as Partial<LiveRunFailure> | undefined)?.liveCalls === 1) {
        singleAttemptConcepts += 1;
      }
    }
  }

  // PHASE 1 daily-spend increment (binding §14). Record the ACTUAL billed
  // spend for this request: `spentImages` counts every live ai.run that
  // settled as a fulfilled concept, PLUS the recorded cost of rejected
  // concepts (their attempts were billed too). The write is pinned to the
  // day the pre-check read and the reservations booked, so a request
  // crossing midnight records on ONE ledger day. Best-effort KV
  // write: failures are swallowed inside addLogoSpend (never fail the
  // request). Runs on BOTH the 200 + 503 path because Recraft bills per-call
  // regardless of whether the candidate survives the dedupe/quality gate.
  const requestCostUsd = spentImages * RECRAFT_STANDARD_COST_USD + failedCostUsd;
  // The day the pre-check read and BOTH reservations booked (the Pro per-key
  // ledger and the shared free pool are pinned to it), so a midnight-crossing
  // request records on ONE ledger day. All-cached requests have no day and
  // no cost — addLogoSpend no-ops.
  const recordDay = spendDay ?? freeSpendDay ?? undefined;
  await addLogoSpend(
    c.env.CACHE,
    shareCaller,
    requestCostUsd,
    recordDay,
  );

  if (proSpendDay !== null) {
    await settleReservation(proSpendStub(c, caller), proSpendDay, singleAttemptConcepts * 8);
  }
  if (freeSpendDay !== null) {
    await settleReservation(freeBudgetStub(c), freeSpendDay, singleAttemptConcepts * 8);
  }
  if (shareSpendDay !== null) {
    await settleReservation(proSpendStub(c, shareCaller), shareSpendDay, singleAttemptConcepts * 8);
  }

  // If every concept failed, surface a FRIENDLY 503 (raw detail logged already
  // inside runConcept; the body carries only the mapped message).
  if (candidates.length === 0) {
    const friendly = classifyLogoError(lastError);
    return errorResponse(c, "LOGO_GENERATION_FAILED", friendly.message, 503);
  }

  const budget: LogoBudget = {
    models: [...models],
    // perModel is no longer the loop driver; pass through for reportability.
    perModel: req.perModel!,
    totalImages: candidates.length,
    estimatedCostUsd: Math.round(requestCostUsd * 1000) / 1000,
  };

  const body: LogoResponse = {
    name: req.name,
    candidates,
    budget,
  };
  return c.json(body);
});

// ---------------------------------------------------------------------------
// POST /api/logo/refine — Pro refinement of a SELECTED mark (opt-in, $0.30)
// ---------------------------------------------------------------------------

logoRoute.post("/api/logo/refine", async (c) => {
  const parsed = await parseBody(c, logoRefineRequestSchema);
  if (!parsed.ok) return errorResponse(c, "VALIDATION_ERROR", parsed.error, 400);

  const req = parsed.data;
  const adapter = getLogoAdapter(c.env);
  const size = req.size!;

  // Build the adapter input with conditional spreads so `palette.accent` is
  // only present as a concrete string (exactOptionalPropertyTypes: the zod-
  // inferred `accent?: string | undefined` is narrowed by the truthiness check).
  const palette = req.palette;
  const refineInput: LogoRefineInput = {
    name: req.name,
    markSvg: req.markSvg,
    size,
    ...(palette
      ? {
          palette: {
            primary: palette.primary,
            ...(palette.accent ? { accent: palette.accent } : {}),
          },
        }
      : {}),
    ...(req.brief ? { brief: req.brief } : {}),
  };

  // Cache-first. The cache `salt` folds the source markSvg + the primary/accent
  // palette into the key (the prompt already embeds markSvg verbatim, so the
  // salt is belt-and-suspenders against any prompt-template drift). The key
  // therefore varies per (model | prompt | size | palette | markSvg) per the
  // binding, and identical refines are free on repeat.
  const cacheKey = await logoCacheKey({
    model: REFINE_MODEL,
    // The adapter builds the refine prompt from the same inputs; recompute it
    // here purely for cache-keying so a cache hit does NOT need a live call.
    prompt: refinePromptFingerprint(refineInput),
    size,
    salt: JSON.stringify({
      refine: true,
      markSvgSha: await sha256Hex(req.markSvg),
      primary: req.palette?.primary ?? "",
      accent: req.palette?.accent ?? "",
    }),
  });

  const cachedSvg = await readLogo(c.env.CACHE, cacheKey);
  if (cachedSvg !== null) {
    const checksum = await sha256Hex(cachedSvg);
    console.log(
      JSON.stringify({
        prefix: "logo.refine",
        model: REFINE_MODEL,
        cached: true,
        checksum,
      }),
    );
    emitMetric("logo.refined", {
      model: REFINE_MODEL,
      cached: true,
      ok: true,
      costUsd: 0,
    });
    return c.json(refineResponse(req.name, cachedSvg, checksum, 0, 0, true));
  }

  // PHASE 1 daily-spend guard (binding §14). Pre-check the per-caller daily
  // Recraft cap BEFORE the live Pro call. Estimate = $0.30 (single attempt);
  // the worst case with one quality retry is $0.60, recorded after via
  // addLogoSpend using the actual `totalCostUsd`. Cache hits (above) skip the
  // cap entirely because they cost nothing — an over-cap caller can still
  // re-fetch a cached refine. Shares the SAME per-caller budget as /api/logo
  // (resolveLogoCaller is the same composite key rateLimit.ts uses), so a
  // caller that exhausts the daily cap on initial generation cannot refine.
  const refineCaller = resolveLogoCaller(c);
  const refineSpendCheck = await checkLogoSpend(
    c.env.CACHE,
    refineCaller,
    RECRAFT_PRO_COST_USD,
    dailyLogoCap(c.env),
  );
  if (!refineSpendCheck.ok) {
    return c.json(DAILY_SPEND_EXCEEDED_BODY, 429);
  }
  // Atomic per-key reservation (refine is Pro-only; see reserveProSpend):
  // worst case = one Pro attempt + one quality retry = 2 × $0.30. Cache hits
  // returned above never reach this point.
  const refineSpendDay = await reserveProSpend(c, refineCaller, 60, refineSpendCheck.total, refineSpendCheck.day);
  if (refineSpendDay === null) {
    return c.json(DAILY_SPEND_EXCEEDED_BODY, 429);
  }

  // Live Pro call with the shared quality-retry policy. The retry helper logs
  // + emits the canonical metric for every paid attempt (initial, discarded
  // quality retry, survivor); the candidate's `costUsd` carries the cumulative
  // spend so totals reconcile with the Recraft invoice (§14 cost provenance).
  let result: LiveRunResult<LogoResult>;
  try {
    result = await runLiveWithQualityRetry(() => adapter.refine(refineInput), {
      prefix: "logo.refine",
      metric: "logo.refined",
      model: REFINE_MODEL,
      costPerAttempt: RECRAFT_PRO_COST_USD,
    });
  } catch (err) {
    // Surface the cumulative spend even on the failure path: a quality-failed
    // attempt STILL bills $0.30 (binding §14 cost provenance), and a fully-
    // failed refine (2 quality misses) bills $0.60. Network/timeout failures
    // leave totalCostUsd=0 (uncertain whether ai.run fired upstream) so this
    // is a no-op in that case — matches the route's existing accounting.
    // runLiveWithQualityRetry re-throws the original error; the catch param is
    // typed unknown (no `any`).
    const failure = err as LiveRunFailure;
    await addLogoSpend(c.env.CACHE, refineCaller, failure.totalCostUsd, refineSpendCheck.day);
    // Only the first attempt was dispatched: the reserved retry slot is unused.
    if (failure.liveCalls === 1) {
      await settleReservation(proSpendStub(c, refineCaller), refineSpendDay, 30);
    }
    console.error(
      JSON.stringify({
        prefix: "logo.refine.failed",
        model: REFINE_MODEL,
        error: (err as Error | undefined)?.message ?? "unknown",
        attempts: failure.attempts,
        liveCalls: failure.liveCalls,
        costUsd: failure.totalCostUsd,
      }),
    );
    emitMetric("logo.refined", {
      model: REFINE_MODEL,
      cached: false,
      ok: false,
      error: (err as Error | undefined)?.message ?? "unknown",
      // Cumulative spend across ALL attempts (including discarded quality
      // failures) — never 0 when Recraft actually billed.
      costUsd: failure.totalCostUsd,
      attempts: failure.attempts,
      liveCalls: failure.liveCalls,
    });
    const friendly = classifyLogoError(err);
    return errorResponse(c, "LOGO_GENERATION_FAILED", friendly.message, 503);
  }

  await writeLogo(c.env.CACHE, cacheKey, result.value.svg);
  await addLogoSpend(c.env.CACHE, refineCaller, result.totalCostUsd, refineSpendCheck.day);
  // Success on the first attempt: the reserved retry slot (30c) never fired.
  if (result.liveCalls === 1) {
    await settleReservation(proSpendStub(c, refineCaller), refineSpendDay, 30);
  }
  return c.json(
    refineResponse(
      req.name,
      result.value.svg,
      result.value.checksum,
      result.value.latencyMs,
      result.totalCostUsd,
      false,
    ),
  );
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Resolve the optional `concept` selector against the built concept list.
 *  - unset          -> all concepts (parallel generation)
 *  - numeric index  -> the concept at that index (out-of-range -> empty set,
 *                      which the route turns into a 503 friendly fallback)
 *  - label string   -> the concept whose label matches (case-insensitive);
 *                      unknown label -> empty set (-> 503 friendly fallback)
 *  - anything else  -> all concepts (treated as unset)
 */
function resolveConceptFilter<T extends { readonly label: string }>(
  concepts: readonly T[],
  concept: unknown,
): T[] {
  if (concept === undefined) return [...concepts];
  if (typeof concept === "number") {
    if (!Number.isInteger(concept) || concept < 0 || concept >= concepts.length) {
      return [];
    }
    return [concepts[concept]!];
  }
  if (typeof concept === "string") {
    const lower = concept.toLowerCase();
    const hit = concepts.find((c) => c.label.toLowerCase() === lower);
    return hit ? [hit] : [];
  }
  return [...concepts];
}

/** Outcome of one concept task: its collected candidate, plus how many live
 *  images it spent (0 on a pure cache hit). The candidate is never null —
 *  dedupe happens later, at the route's checksum set. */
interface ConceptOutcome {
  readonly candidate: LogoCandidate;
  readonly spentImages: number;
}

/** Build the adapter input for one concept (also the cache-key input). */
function conceptInput(
  concept: { readonly label: string; readonly prompt: string },
  model: LogoModelId,
  size: "1024x1024",
  forcedPalette: { readonly ink: string },
): LogoInput {
  return {
    name: "", // not used by the adapter for the call body; cached key uses prompt
    prompt: concept.prompt,
    model,
    size,
    palette: forcedPalette,
  };
}

/**
 * Run ONE concept end-to-end: route-probed cache hit (free repeat) -> live
 * adapter call (with one quality-gate retry) -> structured log + metric.
 * The CACHE PROBE and the CHECKSUM DEDUPE live in the route (R9): keeping
 * them out of this task is what lets reservations cover only live concepts.
 *
 * Catches all errors EXCEPT letting them reject the returned promise — the
 * caller's Promise.allSettled turns a rejection into a "failed concept" that
 * does not affect the others. Quality failures retry ONCE inside this task
 * (the retry budget is per-concept, not per-batch).
 */
async function runConcept(args: {
  readonly adapter: ReturnType<typeof getLogoAdapter>;
  readonly env: Env;
  readonly concept: { readonly label: string; readonly prompt: string };
  readonly input: LogoInput;
  readonly cacheKey: string;
  /** Result of the route's cache probe (null = miss → live call). */
  readonly cachedSvg: string | null;
}): Promise<ConceptOutcome> {
  const { adapter, env, concept, input, cacheKey, cachedSvg } = args;
  const model = input.model;
  const promptHash = await sha256Hex(concept.prompt);

  // Cache hit (probed by the route) -> free repeat.
  if (cachedSvg !== null) {
    const checksum = await sha256Hex(cachedSvg);
    console.log(
      JSON.stringify({
        prefix: "logo.call",
        model,
        concept: concept.label,
        promptHash,
        cached: true,
        checksum,
      }),
    );
    emitMetric("logo.generated", {
      model,
      concept: concept.label,
      cached: true,
      ok: true,
      costUsd: 0,
    });
    return {
      candidate: {
        model,
        svg: cachedSvg,
        prompt: concept.prompt,
        concept: concept.label,
        latencyMs: 0,
        costUsd: 0,
        checksum,
        cached: true,
      },
      spentImages: 0,
    };
  }

  // Live call with ONE quality-gate retry. Network/timeout/auth errors do NOT
  // retry (binding §14) — runLiveWithQualityRetry rethrows them so the
  // allSettled caller records a failed concept. COST PROVENANCE (binding §14
  // + types.ts:14 "MUST persist cost for every call"): Recraft bills the
  // instant `ai.run` fires, BEFORE the adapter's quality gate runs. A quality-
  // failed attempt therefore spends real money even though its SVG is
  // discarded. The helper BILLs + LOGs every paid call so the route's totals
  // reconcile with Recraft's invoice; the candidate's `costUsd` carries the
  // CUMULATIVE spend and `spentImages` counts every paid call.
  const run = await runLiveWithQualityRetry(() => adapter.generate(input), {
    prefix: "logo.call",
    metric: "logo.generated",
    model,
    concept: concept.label,
    promptHash,
    costPerAttempt: RECRAFT_STANDARD_COST_USD,
  });

  await writeLogo(env.CACHE, cacheKey, run.value.svg);

  return {
    candidate: {
      model,
      svg: run.value.svg,
      prompt: concept.prompt,
      concept: concept.label,
      latencyMs: run.value.latencyMs,
      // Cumulative spend across ALL attempts for this concept (discarded junk
      // + survivor). Each attempt also has its own per-call `logo.call` log.
      costUsd: run.totalCostUsd,
      checksum: run.value.checksum,
      cached: false,
    },
    spentImages: run.liveCalls,
  };
}

/**
 * Live-call retry helper. Runs `fn` once, retries EXACTLY ONCE on a
 * `LogoQualityError` (junk-but-parsed), and rethrows any other error
 * immediately (binding §14: no auto-retry on ambiguous network/timeout/auth
 * failures). Emits the canonical structured log line + metric for EVERY paid
 * attempt (failure: ok=false, reason="quality"; success: ok=true). The
 * returned `totalCostUsd` accumulates the survivor's `costUsd` PLUS the
 * per-attempt charge for every discarded quality miss so totals reconcile
 * with the Recraft invoice.
 *
 * On the failure path the helper rethrows the original error AFTER enriching
 * it with the run's spend telemetry (attempts/liveCalls/totalCostUsd) via the
 * `LiveRunFailure` shape — callers `catch (err)` and read those fields through
 * a single typed cast.
 */
async function runLiveWithQualityRetry<T extends LogoResult>(
  fn: () => Promise<T>,
  log: {
    readonly prefix: "logo.call" | "logo.refine";
    readonly metric: "logo.generated" | "logo.refined";
    readonly model: string;
    readonly concept?: string;
    readonly promptHash?: string;
    readonly costPerAttempt: number;
  },
): Promise<LiveRunResult<T>> {
  let liveCalls = 0;
  let attempts = 0;
  let totalCostUsd = 0;
  let result: T | undefined;
  let lastError: unknown;

  while (result === undefined && attempts < 2) {
    attempts++;
    liveCalls++;
    const attemptKind = attempts === 1 ? "initial" : "retry";
    const timer = startTimer();
    try {
      result = await fn();
      totalCostUsd += result.costUsd;
    } catch (err) {
      lastError = err;
      if (!(err instanceof LogoQualityError)) {
        // Ambiguous failure (network/timeout/auth) — NO retry (§14). Spend for
        // this attempt is uncertain (depends on whether ai.run fired upstream)
        // so we do NOT attribute a cost; rethrow fast. Attach the run's
        // billing telemetry so the failure-path caller can record spend.
        throw Object.assign(err as Error, {
          attempts,
          liveCalls,
          totalCostUsd,
        } as LiveRunFailure);
      }
      // Recraft already billed ai.run for this attempt before the quality gate
      // rejected it. Attribute the spend so totals reconcile with the invoice;
      // the discarded SVG is NOT cached or surfaced.
      totalCostUsd += log.costPerAttempt;
      const failureLog = {
        prefix: log.prefix,
        model: log.model,
        ...(log.concept ? { concept: log.concept } : {}),
        ...(log.promptHash ? { promptHash: log.promptHash } : {}),
        cached: false,
        ok: false,
        reason: "quality",
        attempt: attemptKind,
        latencyMs: timer.elapsedMs(),
        costUsd: log.costPerAttempt,
      };
      console.log(JSON.stringify(failureLog));
      emitMetric(log.metric, failureLog);
      // Loop continues to the one allowed retry (or falls through + rethrows
      // below when attempts === 2).
    }
  }

  if (result === undefined) {
    // Both attempts quality-failed — surface the second quality error with the
    // run's billing telemetry attached.
    throw Object.assign(lastError as Error, {
      attempts,
      liveCalls,
      totalCostUsd,
    } as LiveRunFailure);
  }

  const successLog = {
    prefix: log.prefix,
    model: log.model,
    ...(log.concept ? { concept: log.concept } : {}),
    ...(log.promptHash ? { promptHash: log.promptHash } : {}),
    cached: false,
    checksum: result.checksum,
    latencyMs: result.latencyMs,
    costUsd: result.costUsd,
    attempts,
  };
  console.log(JSON.stringify(successLog));
  emitMetric(log.metric, successLog);

  return { value: result, totalCostUsd, attempts, liveCalls };
}

/** Successful run result with cumulative spend telemetry. */
interface LiveRunResult<T> {
  readonly value: T;
  readonly totalCostUsd: number;
  readonly attempts: number;
  readonly liveCalls: number;
}

/**
 * Failure-path telemetry attached to a rethrown error so the catch site can
 * record the run's spend without re-deriving it. Accessed via a single typed
 * cast on `err as LiveRunFailure` — the fields are optional because the
 * original Error type is preserved.
 */
interface LiveRunFailure {
  readonly attempts: number;
  readonly liveCalls: number;
  readonly totalCostUsd: number;
}

/**
 * Build a refine-prompt fingerprint for cache-keying ONLY. This mirrors the
 * adapter's buildRefinePrompt closely enough that identical (name|markSvg|
 * palette|brief|size) inputs produce the same fingerprint; it does NOT need to
 * be byte-identical to the live prompt because the cache `salt` independently
 * folds markSvg+palette in. Kept simple + dependency-free.
 */
function refinePromptFingerprint(input: {
  readonly name: string;
  readonly markSvg: string;
  readonly size: string;
  readonly palette?: { readonly primary: string; readonly accent?: string };
  readonly brief?: string;
}): string {
  return [
    "refine",
    input.name,
    input.size,
    input.palette?.primary ?? "",
    input.palette?.accent ?? "",
    input.brief ?? "",
  ].join("|");
}

/** Assemble the LogoResponse envelope for the refine route (one candidate). */
function refineResponse(
  name: string,
  svg: string,
  checksum: string,
  latencyMs: number,
  costUsd: number,
  cached: boolean,
): LogoResponse {
  const candidate: LogoCandidate = {
    model: REFINE_MODEL,
    svg,
    prompt: "Pro refine of selected mark",
    concept: "Refined",
    latencyMs,
    costUsd,
    checksum,
    cached,
  };
  return {
    name,
    candidates: [candidate],
    budget: {
      models: [REFINE_MODEL],
      perModel: 1,
      totalImages: cached ? 0 : 1,
      estimatedCostUsd: costUsd,
    },
  };
}
