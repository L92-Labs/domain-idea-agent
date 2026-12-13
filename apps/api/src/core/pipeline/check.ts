/**
 * Stage 2 — per-round core (formerly the `runRound` closure in
 * routes/suggest.ts): score → availability ∥ per-name research → ranked rows.
 *
 * Streaming shape: `checkRound` returns two promises — rows ranked right after
 * availability answers (the "checked" event) and the same rows re-ranked once
 * per-name research resolves (the "enriched" event). The JSON transport awaits
 * both; the NDJSON transport flushes them separately for progressive render.
 */
import type { AvailabilityResult, NameSignals, TldOption } from "@domain-idea-agent/schemas";
import type { NameCandidate } from "../namegen.ts";
import { scoreName, scoreTld, tldTier, deriveCrowding, crowdingPenalty } from "../scoring.ts";
import { deriveSignals, TM_SET } from "../filters.ts";
import { researchName, type NameResearch } from "../enrich/index.ts";
import { buildRegisterLinks } from "../availability/register-links.ts";
import type { ScoredRow } from "./types.ts";

/** §8b: per-name pre-research covers the top 30 scored names of each round. */
const RESEARCH_MAX = 30;

/** Sort helper: free (true) > unknown (null) > taken (false). */
export function rankAvail(a: boolean | null): number {
  return a === true ? 2 : a === null ? 1 : 0;
}

/** Cross-round ranking: free-TLD first, then (score − crowdingPenalty), then score. */
export function rankRows(rows: ScoredRow[]): ScoredRow[] {
  return rows.sort(
    (x, y) =>
      Number(y.hasFree) - Number(x.hasFree) ||
      y.score - crowdingPenalty(y.crowding) - (x.score - crowdingPenalty(x.crowding)) ||
      y.score - x.score,
  );
}

export interface RoundSharedState {
  availMap: Map<string, AvailabilityResult>;
  researchMap: Map<string, NameResearch>;
  seenNames: Set<string>;
}

export interface RoundContext {
  provider: { check(domains: string[]): Promise<AvailabilityResult[]>; registerUrl(domain: string): string | null };
  cache: KVNamespace;
  shared: RoundSharedState;
  idea: string;
  tldsUsed: string[];
  enrichEnv: {
    GITHUB_TOKEN?: string;
    DOCKERHUB_USERNAME?: string;
    DOCKERHUB_PAT?: string;
  };
}

export interface RoundResult {
  /** Rows ranked by availability + base score (crowding still "unknown"). */
  checkedRows: Promise<ScoredRow[]>;
  /** Same rows, patched with research (crowding) and re-ranked. */
  enrichedRows: Promise<ScoredRow[]>;
  /** Availability checks issued this round (budget accounting). */
  availChecks: number;
}

export function checkRound(ctx: RoundContext, pool: NameCandidate[]): RoundResult {
  const { shared, tldsUsed } = ctx;

  const scored = pool
    .map((cand) => ({
      cand,
      signals: deriveSignals(cand.name),
      ...scoreName({ name: cand.name, brandability: cand.brandability, tmList: TM_SET }),
    }))
    .sort((a, b) => b.score - a.score);
  const researchTargets = scored
    .slice(0, RESEARCH_MAX)
    .map((s) => s.cand.name)
    .filter((n) => !shared.researchMap.has(n));

  const fqdnsToCheck: string[] = [];
  for (const item of scored) {
    for (const tld of tldsUsed) {
      const fqdn = `${item.cand.name}.${tld}`;
      if (!shared.availMap.has(fqdn)) fqdnsToCheck.push(fqdn);
    }
  }

  const availPromise: Promise<AvailabilityResult[]> =
    fqdnsToCheck.length > 0
      ? ctx.provider.check(fqdnsToCheck)
      : Promise.resolve([]);
  const researchDone = Promise.allSettled(
    researchTargets.map((name) => researchName(name, ctx.cache, ctx.enrichEnv)),
  ).then((settled) => {
    researchTargets.forEach((name, i) => {
      const r = settled[i];
      if (r?.status === "fulfilled") shared.researchMap.set(name, r.value);
    });
  });

  const checkedRows = availPromise.then((freshAvail) => {
    for (const a of freshAvail) shared.availMap.set(a.domain, a);
    return rankRows(buildCheckedRows(ctx, scored));
  });

  // `.catch` keeps the derived promise from becoming an unhandled rejection
  // when the availability phase fails and the orchestrator takes the error
  // path without ever awaiting `enrichedRows`.
  const enrichedRows = checkedRows
    .then(async (rows) => {
      await researchDone;
      for (const row of rows) {
        const research = shared.researchMap.get(row.name);
        if (research) {
          row.research = research;
          row.crowding = deriveCrowding(research.namespaces, research.collision);
        }
      }
      return rankRows(rows);
    })
    .catch(() => [] as ScoredRow[]);

  return {
    checkedRows,
    enrichedRows,
    availChecks: fqdnsToCheck.length,
  };
}

/** Build one ScoredRow per scored candidate from the shared availability map. */
function buildCheckedRows(
  ctx: RoundContext,
  scored: {
    cand: NameCandidate;
    signals: NameSignals;
    score: number;
    breakdown: Record<string, number>;
  }[],
): ScoredRow[] {
  const { shared, idea, tldsUsed } = ctx;
  return scored.map(({ cand, score, breakdown, signals }) => {
    const tldOptions: TldOption[] = tldsUsed
      .map((tld) => {
        const fqdn = `${cand.name}.${tld}`;
        const a = shared.availMap.get(fqdn);
        const available = a?.available ?? null; // null = unknown — never guess
        const tldScore = scoreTld(tld, idea);
        const option: TldOption = {
          tld,
          domain: fqdn,
          available,
          priceUsd: a?.priceUsd ?? null,
          tier: tldTier(tld),
          score: tldScore.score,
          registerUrl: available === true ? ctx.provider.registerUrl(fqdn) : null,
        };
        if (tldScore.ideaFit) option.ideaFit = true;
        if (tldScore.meaning) option.meaning = tldScore.meaning;
        if (a?.source) option.availabilitySource = a.source;
        if (a?.reason !== undefined) option.availabilityReason = a.reason;
        // P3 — drop-date intel on taken endings only (a free domain has no
        // expiry worth showing).
        if (available === false && a?.expiresAt) option.expiresAt = a.expiresAt;
        // R1 — the decision moment: FREE endings carry account-neutral
        // "register at" links (public registrar search pages, no affiliate).
        if (available === true) option.registerLinks = buildRegisterLinks(fqdn);
        return option;
      })
      .sort(
        (x, y) =>
          rankAvail(y.available) - rankAvail(x.available) ||
          y.score - x.score ||
          x.tld.localeCompare(y.tld),
      );

    const research = shared.researchMap.get(cand.name) ?? null;
    const crowding = research
      ? deriveCrowding(research.namespaces, research.collision)
      : ("unknown" as const);

    return {
      name: cand.name,
      score,
      scoreBreakdown: breakdown,
      crowding,
      tlds: tldOptions,
      research,
      signals,
      ...(cand.crossLanguageCollision
        ? { crossLanguageCollision: cand.crossLanguageCollision }
        : {}),
      ...(cand.rationale ? { rationale: cand.rationale } : {}),
      hasFree: tldOptions.some((t) => t.available === true),
      webScreened: false,
    } satisfies ScoredRow;
  });
}
