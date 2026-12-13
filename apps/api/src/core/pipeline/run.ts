/**
 * Pipeline orchestrator (T1+P2). Owns the whole /api/suggest flow that used to
 * live inline in routes/suggest.ts and yields SuggestEvents as stages land.
 *
 * Transports:
 *   - routes/suggest.ts (JSON) awaits the generator, folds events via
 *     foldSuggestEvents, and returns the byte-compatible SuggestResponse.
 *   - routes/suggest-stream.ts (NDJSON) serializes each event as it is
 *     yielded, so the web can render checked rows in ~1-2s instead of waiting
 *     for the full pipeline.
 *
 * Budget invariants preserved from the pre-refactor route:
 *   - MAX_CHECKS (100) availability subrequests PER REQUEST, shared across
 *     both professional rounds (round 2 only spends the leftover).
 *   - ADR-9: at most MAX_PRO_BRAVE_SEARCHES / MAX_PRO_AI_REVIEWS (30/30) per
 *     REQUEST across both rounds; explore mode makes zero such calls.
 */
import type { NameResult, WebSearch } from "@domain-idea-agent/schemas";
import { scoreTld, tldTier } from "../scoring.ts";
import { emitMetric, startTimer } from "../../lib/metrics.ts";
import type { NameCandidate } from "../namegen.ts";
import type { PipelineDeps, PipelineEnv, PipelineInput, ScoredRow } from "./types.ts";
import type { AvailabilityProvider } from "../availability/provider.ts";
import type { SuggestEvent } from "./events.ts";
import { loadCandidatePool, regeneratePool, dedupeAndFilter } from "./generate.ts";
import { checkRound, type RoundSharedState } from "./check.ts";
import { filterDomainAndCrowding, screenRows } from "./screen.ts";
import {
  buildNameResult,
  countUnknowns,
  deriveProfessionalSummary,
  probeHistoryTop,
  sortGlobal,
} from "./shape.ts";

const MAX_CHECKS = 100; // availability subrequest cap (name×TLD combos) PER REQUEST
const MAX_RESULTS = 25; // name rows returned
// ADR-9 (NON-NEGOTIABLE) caps — single source of truth, shared across rounds.
const MAX_PRO_BRAVE_SEARCHES = 30;
const MAX_PRO_AI_REVIEWS = 30;

/** Route seam: bind the Env + resolved availability provider into the pipeline. */
export function createPipelineDeps(
  env: PipelineEnv,
  provider: AvailabilityProvider,
): PipelineDeps {
  return { env, provider };
}

/** Provisional (pre-verdict) projection of a ScoredRow for `rows` events. */
function toProvisional(row: ScoredRow): NameResult {
  return {
    name: row.name,
    score: row.score,
    scoreBreakdown: row.scoreBreakdown,
    crowding: row.crowding,
    tlds: row.tlds,
    enrichment: null,
    signals: row.signals,
    ...(row.crossLanguageCollision
      ? { crossLanguageCollision: row.crossLanguageCollision }
      : {}),
    ...(row.rationale ? { rationale: row.rationale } : {}),
  };
}

/**
 * Run the full suggest pipeline, yielding events. Every failure mode becomes
 * an `error` event (the transports decide the HTTP shape) — the generator
 * itself never throws for expected failures.
 */
export async function* runSuggestPipeline(
  deps: PipelineDeps,
  input: PipelineInput,
): AsyncGenerator<SuggestEvent> {
  const { env } = deps;
  const t = startTimer();
  const searchId = crypto.randomUUID();
  const ownableOnly = input.mode === "professional";
  const idea = input.idea;

  // ---- Stage 1: candidate pool (cache-first) --------------------------------
  yield { type: "status", stage: "generating", round: 1 };
  let pool: Awaited<ReturnType<typeof loadCandidatePool>>;
  try {
    pool = await loadCandidatePool(env, {
      idea,
      tlds: input.tlds,
      maxLength: input.maxLength,
      allowHyphens: input.allowHyphens,
      language: input.language,
      direction: input.direction,
    });
  } catch (e) {
    yield {
      type: "error",
      code: "NAMEGEN_FAILED",
      message: (e as Error)?.message ?? "name-gen error",
      status: 502,
    };
    return;
  }
  if (pool.candidates.length === 0) {
    yield {
      type: "error",
      code: "NO_NAMES",
      message: "name generation produced no valid candidates",
      status: 502,
    };
    return;
  }

  // ---- Budget planning (identical formulas to the pre-refactor route) ------
  const sortedTlds = [...new Set(input.tlds)].sort(
    (a, b) => scoreTld(b, idea).score - scoreTld(a, idea).score || tldTier(a) - tldTier(b),
  );
  const endingsPerNameExplicit =
    typeof input.endingsPerName === "number" ? input.endingsPerName : undefined;
  const perName = endingsPerNameExplicit
    ? Math.max(1, Math.min(sortedTlds.length, endingsPerNameExplicit))
    : Math.max(
        1,
        Math.min(sortedTlds.length, Math.floor(MAX_CHECKS / pool.candidates.length)),
      );
  const tldsUsed = sortedTlds.slice(0, perName);
  const capHit = tldsUsed.length < sortedTlds.length;

  yield {
    type: "meta",
    searchId,
    mode: input.mode,
    requestedTlds: sortedTlds,
    checkedTlds: tldsUsed,
    requestedTldCount: sortedTlds.length,
    checkedTldCount: tldsUsed.length,
    capHit,
  };

  const filteredCandidates = dedupeAndFilter(pool.candidates, env.CACHE);
  const namesCap = endingsPerNameExplicit
    ? Math.max(1, Math.floor(MAX_CHECKS / perName))
    : MAX_CHECKS;
  const firstPool = filteredCandidates.slice(0, namesCap);
  if (firstPool.length === 0) {
    yield {
      type: "error",
      code: "NO_NAMES",
      message: "all generated candidates were filtered out",
      status: 502,
    };
    return;
  }
  const requestedCount = Math.min(
    MAX_RESULTS,
    input.count ?? 20,
    endingsPerNameExplicit ? firstPool.length : Infinity,
  );

  // ---- Shared cross-round state ---------------------------------------------
  const shared: RoundSharedState = {
    availMap: new Map(),
    researchMap: new Map(),
    seenNames: new Set(),
  };
  const enrichEnv: {
    GITHUB_TOKEN?: string;
    DOCKERHUB_USERNAME?: string;
    DOCKERHUB_PAT?: string;
  } = {};
  if (env.GITHUB_TOKEN) enrichEnv.GITHUB_TOKEN = env.GITHUB_TOKEN;
  if (env.DOCKERHUB_USERNAME) enrichEnv.DOCKERHUB_USERNAME = env.DOCKERHUB_USERNAME;
  if (env.DOCKERHUB_PAT) enrichEnv.DOCKERHUB_PAT = env.DOCKERHUB_PAT;
  const webModel = env.WEB_ANALYSIS_MODEL || env.NAMEGEN_MODEL || "@cf/moonshotai/kimi-k2.6";

  const allRows: ScoredRow[] = [];
  const allCleared: ScoredRow[] = [];
  const allWebRejected: ScoredRow[] = [];
  const allRejectedWithReasons: { name: string; reason: string }[] = [];
  const mergedWebMap = new Map<string, WebSearch>();
  let totalBrave = 0;
  let totalAi = 0;
  let totalAvail = 0;

  const screenDeps = {
    braveApiKey: env.BRAVE_API_KEY,
    ai: env.AI,
    webModel,
    gatewayId: env.AI_GATEWAY_ID,
  };

  // ---- One round: check → (pro) filter + screen -----------------------------
  // Inner async GENERATOR (not a plain async function) so stage events stream
  // out of the round boundary as they land.
  async function* runRound(
    roundPool: NameCandidate[],
    round: number,
  ): AsyncGenerator<SuggestEvent, { cleared: ScoredRow[] } | null> {
    yield { type: "status", stage: "checking", round };
    const r = checkRound(
      { provider: deps.provider, cache: env.CACHE, shared, idea, tldsUsed, enrichEnv },
      roundPool,
    );
    let checked: ScoredRow[];
    try {
      checked = await r.checkedRows;
    } catch (e) {
      yield {
        type: "error",
        code: "NAMEGEN_FAILED",
        message: (e as Error)?.message ?? "name-gen error",
        status: 502,
      };
      return null;
    }
    totalAvail += r.availChecks;
    yield { type: "rows", stage: "checked", rows: checked.map(toProvisional) };
    yield { type: "status", stage: "researching", round };

    let enriched: ScoredRow[];
    try {
      enriched = await r.enrichedRows;
    } catch {
      enriched = checked; // research failures already degrade per-name; availability stands
    }
    yield { type: "rows", stage: "enriched", rows: enriched.map(toProvisional) };

    for (const row of enriched) {
      if (!shared.seenNames.has(row.name)) {
        shared.seenNames.add(row.name);
        allRows.push(row);
      }
    }

    if (!ownableOnly) {
      allCleared.push(...enriched);
      return { cleared: enriched };
    }

    const { filtered, rejectedWithReasons } = filterDomainAndCrowding(enriched);
    allRejectedWithReasons.push(...rejectedWithReasons);

    yield { type: "status", stage: "screening", round };
    const outcome = await screenRows(
      screenDeps,
      {
        remainingBrave: Math.max(0, MAX_PRO_BRAVE_SEARCHES - totalBrave),
        remainingAi: Math.max(0, MAX_PRO_AI_REVIEWS - totalAi),
      },
      filtered,
      round === 2,
    );
    totalBrave += outcome.braveCalls;
    totalAi += outcome.aiReviews;
    allCleared.push(...outcome.cleared);
    allWebRejected.push(...outcome.webRejected);
    allRejectedWithReasons.push(...outcome.rejectedWithReasons);
    for (const [k, v] of outcome.webMap) mergedWebMap.set(k, v);
    return { cleared: outcome.cleared };
  }

  // ---- Round 1 ---------------------------------------------------------------
  const round1 = yield* runRound(firstPool, 1);
  if (round1 === null) return;

  // ---- Round 2 (professional recovery loop only) ------------------------------
  // Regenerates from rejection feedback and spends only the LEFTOVER budgets.
  let rounds = 1;
  if (
    ownableOnly &&
    allCleared.length < requestedCount &&
    allRejectedWithReasons.length > 0
  ) {
    const avoid = allRejectedWithReasons
      .slice(0, 30)
      .map((r) => ({ name: r.name, reason: r.reason }));
    yield { type: "status", stage: "generating", round: 2 };
    const round2Candidates = await regeneratePool(env, {
      idea,
      maxLength: input.maxLength,
      allowHyphens: input.allowHyphens,
      language: input.language,
      avoid,
    });
    const remaining = Math.max(0, MAX_CHECKS - totalAvail);
    const pool2 = dedupeAndFilter(round2Candidates, env.CACHE)
      .filter((cand) => !shared.seenNames.has(cand.name))
      .slice(0, remaining);
    if (pool2.length > 0) {
      const round2 = yield* runRound(pool2, 2);
      if (round2 !== null) rounds = 2;
    }
  }

  // ---- Post-round shaping -----------------------------------------------------
  yield { type: "status", stage: "shaping", round: rounds };
  sortGlobal(allCleared);
  const top = allCleared.slice(0, requestedCount);
  const historyMap = await probeHistoryTop(top, env.CACHE);

  const results: NameResult[] = top.map((row) =>
    buildNameResult(row, mergedWebMap, historyMap, true),
  );
  allWebRejected.sort((x, y) => y.score - x.score);
  const webRejected: NameResult[] = allWebRejected
    .slice(0, MAX_RESULTS)
    .map((row) => buildNameResult(row, mergedWebMap, null, false));

  const professionalSummary = deriveProfessionalSummary({
    ownableOnly,
    resultsCount: results.length,
    requestedCount,
    rejectedCount: allRejectedWithReasons.length,
    rounds,
  });

  // M2.5 — findMore affordance. Free-signal only; capped at 30 (ADR-9 budget).
  const findMore = ownableOnly
    ? {
        instruction: "shorter, more coinable, avoiding the patterns above",
        avoid: allRejectedWithReasons.slice(0, 30),
      }
    : undefined;

  const outcome: "success" | "empty" = results.length === 0 ? "empty" : "success";
  const { availabilityUnknown, historyUnknown, nsUnknown, collisionUnknown } = countUnknowns(
    allRows,
    top,
    results,
  );
  emitMetric("source.unknown", {
    searchId,
    availabilityUnknown,
    historyUnknown,
    nsUnknown,
    collisionUnknown,
  });
  emitMetric("suggest.request", {
    searchId,
    mode: input.mode,
    outcome,
    cached: pool.cacheHit,
    capHit,
    candidatesTotal: firstPool.length,
    resultsCount: results.length,
    webRejectedCount: ownableOnly ? webRejected.length : 0,
    rounds,
    braveSearches: totalBrave,
    aiReviews: totalAi,
    availChecks: totalAvail,
    durationMs: t.elapsedMs(),
    namegenMs: pool.namegenMs,
  });

  yield { type: "results", results };
  if (ownableOnly) yield { type: "rejected", rows: webRejected };
  yield {
    type: "summary",
    ...(professionalSummary ? { professionalSummary } : {}),
    ...(ownableOnly
      ? {
          budget: {
            rounds,
            availabilityChecks: totalAvail,
            braveSearches: totalBrave,
            aiReviews: totalAi,
            ...(rounds === 2 ? { rejectedSinceRound1: allRejectedWithReasons.length } : {}),
          },
        }
      : {}),
    ...(findMore ? { findMore } : {}),
  };
  yield { type: "done", outcome };
}
