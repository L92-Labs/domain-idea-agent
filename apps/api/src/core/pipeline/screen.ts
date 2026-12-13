/**
 * Stage 3 — professional-mode filtering + the bounded wider-web screen
 * (formerly the pro half of the `runRound` closure in routes/suggest.ts).
 *
 * ADR-9 (NON-NEGOTIABLE): Brave + AI web-review are capped by budget counters
 * owned by the orchestrator (`run.ts`) — the `remainingBrave`/`remainingAi`
 * inputs below. ONE Brave search + ONE AI review per candidate, no retries,
 * no fan-out, shared across BOTH rounds.
 */
import type { WebSearch } from "@domain-idea-agent/schemas";
import { braveSearch } from "../enrich/web.ts";
import { reviewWebSearchWithAi } from "../enrich/web-analysis.ts";
import type { ScoredRow } from "./types.ts";

export interface ScreenBudget {
  /** Brave searches still allowed this request (shared across rounds). */
  remainingBrave: number;
  /** AI reviews still allowed this request (shared across rounds). */
  remainingAi: number;
}

export interface ScreenDeps {
  braveApiKey?: string | undefined;
  ai: Ai;
  webModel: string;
  gatewayId?: string | undefined;
}

export interface ScreenOutcome {
  cleared: ScoredRow[];
  webRejected: ScoredRow[];
  rejectedWithReasons: { name: string; reason: string }[];
  webMap: Map<string, WebSearch>;
  braveCalls: number;
  aiReviews: number;
}

/**
 * Domain + crowding filter (professional only). Explore mode keeps all rows —
 * nothing is "rejected", just unfiltered. Returns the filtered rows plus the
 * rejection reasons for the rows that did not survive.
 */
export function filterDomainAndCrowding(rows: ScoredRow[]): {
  filtered: ScoredRow[];
  rejectedWithReasons: { name: string; reason: string }[];
} {
  const filtered = rows.filter((row) => row.hasFree && row.crowding === "low");
  const kept = new Set(filtered.map((r) => r.name));
  const rejectedWithReasons: { name: string; reason: string }[] = [];
  for (const row of rows) {
    if (kept.has(row.name)) continue;
    const reason = !row.hasFree
      ? "No free TLD in the requested set."
      : row.crowding === "high"
        ? "High builder-namespace crowding."
        : row.crowding === "medium"
          ? "Medium builder-namespace crowding."
          : "Crowding could not be verified.";
    rejectedWithReasons.push({ name: row.name, reason });
  }
  return { filtered, rejectedWithReasons };
}

/**
 * Run the wider-web screen over the strongest filtered rows that fit the
 * remaining budget, then partition into cleared vs web-rejected. An unscreened
 * row is NOT cleared — the professional promise is "wider-web vetted".
 */
export async function screenRows(
  deps: ScreenDeps,
  budget: ScreenBudget,
  filteredRows: ScoredRow[],
  isRound2: boolean,
): Promise<ScreenOutcome> {
  const webRejected: ScoredRow[] = [];
  const rejectedWithReasons: { name: string; reason: string }[] = [];
  const webMap = new Map<string, WebSearch>();
  if (filteredRows.length === 0) {
    return { cleared: [], webRejected, rejectedWithReasons, webMap, braveCalls: 0, aiReviews: 0 };
  }

  let braveCalls = 0;
  let aiReviews = 0;

  if (deps.braveApiKey) {
    // Take the FIRST N rows (already ranked best-first) that fit in the
    // remaining budget. The wider-web budget lands on the strongest candidates.
    const screenable = Math.min(
      budget.remainingBrave,
      budget.remainingAi,
      filteredRows.length,
    );
    const webTargets = filteredRows.slice(0, screenable);

    const webSettled = await Promise.all(
      webTargets.map(async (row): Promise<{ name: string; web: WebSearch } | null> => {
        try {
          if (braveCalls >= budget.remainingBrave) return null;
          braveCalls += 1;
          const search = await braveSearch(row.name, deps.braveApiKey);
          if (!search) return null;
          if (aiReviews >= budget.remainingAi) {
            // Brave search ran but the AI review budget is gone — keep the
            // heuristic analysis braveSearch attached; the row stays unscreened.
            return { name: row.name, web: search };
          }
          aiReviews += 1;
          const web = await reviewWebSearchWithAi(
            deps.ai,
            deps.webModel,
            row.name,
            search,
            deps.gatewayId,
          );
          row.webScreened = true;
          return { name: row.name, web };
        } catch {
          return null;
        }
      }),
    );
    for (const result of webSettled) {
      if (result) webMap.set(result.name, result.web);
    }
  }

  // Partition: cleared (passed web) vs web-rejected (failed OR unscreened).
  const cleared: ScoredRow[] = [];
  for (const row of filteredRows) {
    const web = webMap.get(row.name);
    const analysis = web?.analysis;
    const passed =
      row.webScreened &&
      !!analysis &&
      analysis.exactMatchCount === 0 &&
      (analysis.level === "clear" || analysis.level === "light");
    if (passed) {
      cleared.push(row);
    } else {
      webRejected.push(row);
      const reason = !row.webScreened
        ? isRound2
          ? "Wider-web budget exhausted before round 2."
          : "Wider-web budget exhausted."
        : analysis?.level === "strong"
          ? "Multiple established sites already use this exact name."
          : analysis?.level === "moderate"
            ? "At least one established site uses this exact name."
            : "Wider-web screen flagged this name.";
      rejectedWithReasons.push({ name: row.name, reason });
    }
  }

  return { cleared, webRejected, rejectedWithReasons, webMap, braveCalls, aiReviews };
}
