/**
 * Stage 4 — post-round shaping (formerly the post-loop section of
 * routes/suggest.ts): pick the top rows, probe domain history for them, build
 * typed NameResults with verdict + survival evidence, split web-rejected
 * rows, and derive the honest professional summary + findMore affordance.
 */
import type {
  Avail,
  Enrichment,
  NameResult,
  NamespaceSource,
  WebSearch,
} from "@domain-idea-agent/schemas";
import { enrichHistory, deriveLiability, UNKNOWN_HISTORY } from "../enrich/index.ts";
import { deriveAdvisory, type VerdictInput } from "../verdict.ts";
import { rankRows } from "./check.ts";
import type { ScoredRow } from "./types.ts";

/** §8b: domain history/liability only for the top 10 rows' best free domain. */
export const HISTORY_TOP_N = 10;

export interface HistoryEntry {
  history: typeof UNKNOWN_HISTORY;
  ok: boolean;
}

/**
 * Probe domain history for the top rows' best free domain (§8b two-phase).
 * Failures degrade to UNKNOWN_HISTORY + ok:false — never cached as clean.
 */
export async function probeHistoryTop(
  top: ScoredRow[],
  kv: KVNamespace,
): Promise<Map<string, HistoryEntry>> {
  const historyRows = top
    .filter((row) => row.research && row.hasFree)
    .slice(0, HISTORY_TOP_N);
  const histories = await Promise.allSettled(
    historyRows.map((row) => enrichHistory(row.tlds[0]!.domain, kv)),
  );
  const map = new Map<string, HistoryEntry>();
  historyRows.forEach((row, i) => {
    const h = histories[i];
    if (h?.status === "fulfilled") map.set(row.name, h.value);
  });
  return map;
}

/**
 * Global cross-round order: free-TLD first, then (score − crowdingPenalty),
 * then score. Applied once over every round's rows before slicing the top N.
 */
export function sortGlobal(rows: ScoredRow[]): ScoredRow[] {
  return rankRows(rows);
}

/**
 * Build a typed NameResult from one ScoredRow. Derives the M2 advisory
 * verdict + survival evidence and the collision split. The verdict call needs
 * to know whether the row was actually web-screened, which is on the
 * ScoredRow (webScreened flag).
 */
export function buildNameResult(
  row: ScoredRow,
  webMap: Map<string, WebSearch>,
  historyMap: Map<string, HistoryEntry> | null,
  withHistory: boolean,
): NameResult {
  const h = historyMap?.get(row.name);
  const research = row.research;
  const web = webMap.get(row.name);

  // M2.4 — collision split. research carries the post-split fields; legacy
  // callers (and the crowding badge) keep using `collision`. When wider-web
  // evidence is present, fold a strong/moderate footprint into `collisionEntity`.
  const collisionExact: Enrichment["collisionExact"] = research?.collisionExact;
  let collisionEntity: Enrichment["collisionEntity"] = research?.collisionEntity;
  if (web?.analysis) {
    const level = web.analysis.level;
    if (level === "strong" || level === "moderate") {
      collisionEntity = "likely";
    }
  }

  const enrichment: Enrichment | null = research
    ? {
        namespaces: research.namespaces as Record<NamespaceSource, Avail>,
        history: withHistory ? (h?.history ?? UNKNOWN_HISTORY) : UNKNOWN_HISTORY,
        collision: research.collision,
        liability: withHistory && h?.ok ? deriveLiability(h.history) : "unknown",
        ...(collisionExact ? { collisionExact } : {}),
        ...(collisionEntity ? { collisionEntity } : {}),
      }
    : null;

  const result: NameResult = {
    name: row.name,
    score: row.score,
    scoreBreakdown: row.scoreBreakdown,
    crowding: row.crowding,
    tlds: row.tlds,
    enrichment,
  };
  result.signals = row.signals;
  if (row.crossLanguageCollision) result.crossLanguageCollision = row.crossLanguageCollision;
  if (row.rationale) result.rationale = row.rationale;
  if (web) result.web = web;

  // M2.3 + M2.5 — advisory verdict + survival evidence. Pure function of
  // existing signals; never changes the base score.
  const verdictInput: VerdictInput = {
    name: row.name,
    hasFreeTld: row.hasFree,
    crowding: row.crowding,
    enrichment,
    web,
    signals: row.signals,
    crossLanguageCollision: row.crossLanguageCollision,
    webScreened: row.webScreened,
  };
  const advisory = deriveAdvisory(verdictInput);
  result.verdict = advisory.verdict;
  if (advisory.verdictReasons.length > 0) result.verdictReasons = advisory.verdictReasons;
  if (advisory.survivalEvidence.length > 0) result.survivalEvidence = advisory.survivalEvidence;

  return result;
}

/** M2 — honest explanation when the strict filters cannot fill the count. */
export function deriveProfessionalSummary(input: {
  ownableOnly: boolean;
  resultsCount: number;
  requestedCount: number;
  rejectedCount: number;
  rounds: number;
}): string | undefined {
  if (!input.ownableOnly) return undefined;
  if (input.resultsCount < input.requestedCount) {
    const rejectedCount = input.rejectedCount;
    return (
      `Returned ${input.resultsCount} of ${input.requestedCount} requested: ` +
      `${rejectedCount} candidate${rejectedCount === 1 ? "" : "s"} were rejected across ` +
      `${input.rounds} round${input.rounds === 1 ? "" : "s"} for crowding, prior use, or wider-web overlap. ` +
      `Use "Find more clean names" to retry with these patterns avoided.`
    );
  }
  if (input.rounds === 2) {
    return (
      `Filled ${input.resultsCount} names after a second generation round ` +
      `(round 1 produced fewer than ${input.requestedCount} cleared candidates).`
    );
  }
  return undefined;
}

/**
 * Aggregate unknown-signal counters across all rows (M3.8 source.unknown
 * rollup). Per-request aggregate — one log line per search.
 */
export function countUnknowns(allRows: ScoredRow[], top: ScoredRow[], results: NameResult[]): {
  availabilityUnknown: number;
  historyUnknown: number;
  nsUnknown: number;
  collisionUnknown: number;
} {
  let availabilityUnknown = 0;
  let nsUnknown = 0;
  let collisionUnknown = 0;
  for (const row of allRows) {
    for (const opt of row.tlds) {
      if (opt.available === null) availabilityUnknown += 1;
    }
    const r = row.research;
    if (r) {
      if (r.collision === "unknown") collisionUnknown += 1;
      for (const v of Object.values(r.namespaces)) {
        if (v === "unknown") nsUnknown += 1;
      }
    }
  }
  let historyUnknown = 0;
  for (const row of top) {
    // history enrichment ran only for `top` rows with a free TLD.
    if (row.research && row.hasFree) {
      const result = results.find((rr) => rr.name === row.name);
      if (result?.enrichment?.liability === "unknown") historyUnknown += 1;
    }
  }
  return { availabilityUnknown, historyUnknown, nsUnknown, collisionUnknown };
}

