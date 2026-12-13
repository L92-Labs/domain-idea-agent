"use client";

import { CURATED_TLDS } from "@domain-idea-agent/schemas";
import type { SuggestResponse } from "@domain-idea-agent/schemas";

/**
 * M1.9 / M2.8 — TLD budget truthfulness.
 *
 * The shared 100-availability-check budget caps the per-name TLD set at
 * floor(MAX_CHECKS / candidates); professional-ready mode further forces
 * perName=1. Both can silently check a strict SUBSET of the requested endings,
 * so we render the exact requested vs checked sets and the budget consumed.
 *
 * Two surfaces:
 *   - <CapTruthPreview /> — shown in the form BEFORE search, derived from the
 *     current `tlds.length` × `count` selection + the chosen mode. Predicts
 *     the per-name set so the user isn't surprised when 9 selected endings
 *     become 1 checked ending in professional mode.
 *   - <CapTruthReport /> — shown ABOVE results AFTER search, sourced from the
 *     M1.9 fields on the response. Honest "checked X of Y" + remaining budget.
 */

const MAX_CHECKS = 100;
// The M1 candidate pool is fixed at 45 (see apps/api routes/suggest.ts
// CANDIDATE_POOL_SIZE). The explore-mode allocation is
//   perName = max(1, min(tlds.length, floor(100 / candidates.length)))
// so with a 45-candidate pool it's effectively 2 per name. We mirror that
// constant here for the pre-search projection; the post-search report reads
// the authoritative values from the M1.9 response fields.
const CANDIDATE_POOL_SIZE = 45;

/**
 * Mirror of the server's per-name TLD allocation. MUST stay in sync with
 * `apps/api/src/routes/suggest.ts` — the authoritative source is the API
 * response; this is only the pre-search projection. The shapes match the
 * documented contract:
 *   - explore + endingsPerName set: perName = min(endingsPerName, tlds.length)
 *       AND namesToProbe = min(count, floor(100 / perName))
 *   - explore + endingsPerName unset: perName = floor(100 / poolSize),
 *       clamped to [1, tlds.length]
 *   - professional: perName = 1 (one best-fit TLD per name)
 *
 * `endingsPerName` is the store sentinel value (0 = Auto). The conversion to
 * undefined vs. an explicit int mirrors `suggestDomains` in lib/api.ts.
 */
function predictPerName(
  tldCount: number,
  _mode: "explore" | "professional",
  endingsPerName?: number,
): number {
  if (tldCount === 0) return 0;
  // Both modes use the same formula (professional mode no longer forces
  // perName=1 — the Brave/AI review is per-name, not per-TLD, so checking
  // more endings costs no expensive budget). User feedback Jul 20, 2026.
  if (endingsPerName && endingsPerName > 0) {
    return Math.max(1, Math.min(endingsPerName, tldCount));
  }
  const computed = Math.floor(MAX_CHECKS / CANDIDATE_POOL_SIZE);
  return Math.max(1, Math.min(computed, tldCount));
}

/**
 * Pre-search projection of how many unique names will be probed. When the user
 * picks an explicit endingsPerName, the server caps the pool at
 * floor(MAX_CHECKS / perName) — mirror that here so the preview matches what
 * the route actually does. Unset endingsPerName keeps `count` (the pool-based
 * formula already keeps total ≤ 100 from the candidate side).
 */
function predictNamesProbed(
  perName: number,
  count: number,
  mode: "explore" | "professional",
  endingsPerName?: number,
): number {
  if (mode === "professional" || !endingsPerName || endingsPerName <= 0) {
    return count;
  }
  const cap = Math.max(1, Math.floor(MAX_CHECKS / perName));
  return Math.min(count, cap);
}

export function CapTruthPreview({
  tlds,
  count,
  mode,
  endingsPerName,
}: {
  tlds: string[];
  count: number;
  mode: "explore" | "professional";
  endingsPerName?: number;
}) {
  const perName = predictPerName(tlds.length, mode, endingsPerName);
  const namesProbed = predictNamesProbed(perName, count, mode, endingsPerName);
  const totalChecks = perName * namesProbed;
  const capHit = perName < tlds.length;
  // Professional mode now uses the same perName formula as explore (user
  // feedback Jul 20: checking 1 TLD in pro mode saved no expensive budget —
  // the Brave/AI review is per-name, not per-TLD). No special-casing needed.
  const professionalByDesign = false;

  if (tlds.length === 0) return null;

  // M2.11 — when an explicit endingsPerName is set (explore mode), the server
  // also caps the probed-name pool at floor(100 / perName). Surface that cap so
  // the user isn't surprised when "20 names" becomes "12 names" after picking
  // 8 endings/name. We render this BEFORE the legacy capHit copy because it is
  // the more precise statement when the user has chosen a depth.
  const explicitDepth =
    mode === "explore" && endingsPerName && endingsPerName > 0 && perName < tlds.length
      ? null
      : mode === "explore" && endingsPerName && endingsPerName > 0
        ? {
            perName,
            namesProbed,
            totalChecks,
            capped: namesProbed < count,
          }
        : null;

  return (
    <p
      className={`cap-truth cap-truth-preview${capHit ? " cap-hit" : ""}`}
      data-mode={mode}
    >
      {explicitDepth ? (
        <>
          <strong>
            {explicitDepth.perName}{" "}
            {explicitDepth.perName === 1 ? "ending" : "endings"}
          </strong>{" "}
          per name × up to {explicitDepth.namesProbed}{" "}
          {explicitDepth.namesProbed === 1 ? "name" : "names"} ={" "}
          {explicitDepth.totalChecks} live checks (under the 100-check budget).
          {explicitDepth.capped
            ? " Fewer names than requested — the depth you chose caps the pool."
            : ""}
        </>
      ) : capHit ? (
        professionalByDesign ? (
          <>
            <strong>One best-fit ending per name</strong> will be checked live
            (Professional-ready uses one ending per name under the bounded web
            review). The remaining {tlds.length - perName}{" "}
            {tlds.length - perName === 1 ? "ending is" : "endings are"} still
            scored, just not live-checked.
          </>
        ) : (
          <>
            <strong>
              {perName} of {tlds.length} endings
            </strong>{" "}
            per name are live-checked — the rest are scored but not probed.
            Pick a depth above to check more.
          </>
        )
      ) : (
        <>
          <strong>
            {perName} {perName === 1 ? "ending" : "endings"}
          </strong>{" "}
          per name × {count} names = {totalChecks} live checks (under the
          100-check budget).
        </>
      )}
    </p>
  );
}

/**
 * Post-search budget report. Renders the M1.9 fields verbatim from the
 * response; never implies the requested set was fully probed when `capHit`
 * is true. Falls back to a sensible "no budget metadata" note for older API
 * builds (the fields are optional for backward compat).
 */
export function CapTruthReport({ response }: { response: SuggestResponse }) {
  const requestedCount = response.requestedTldCount ?? response.requestedTlds?.length;
  const checkedCount = response.checkedTldCount ?? response.checkedTlds?.length;
  const capHit =
    response.capHit ??
    (requestedCount !== undefined &&
      checkedCount !== undefined &&
      checkedCount < requestedCount);

  // Older API build: no M1.9 fields. Say nothing rather than fabricate.
  if (requestedCount === undefined || checkedCount === undefined) {
    return null;
  }

  const checked = response.checkedTlds ?? [];
  const requested = response.requestedTlds ?? [];
  const unchecked = requested.filter((t) => !checked.includes(t));
  const checksUsed =
    response.budget?.availabilityChecks ?? checkedCount * (response.results.length || 0);

  return (
    <div
      className={`cap-truth cap-truth-report${capHit ? " cap-hit" : ""}`}
      role="status"
      aria-live="polite"
    >
      <div className="cap-truth-line">
        <strong>
          Checked {checkedCount} of {requestedCount}{" "}
          {requestedCount === 1 ? "ending" : "endings"}
        </strong>
        <span>
          {checksUsed} of {MAX_CHECKS} availability checks used
        </span>
      </div>
      {capHit && (
        <p className="cap-truth-note">
          {checkedCount < requestedCount
            ? "A strict subset was probed under the 100-check budget. The unchecked endings are still in your selection but were not live-checked."
            : "All selected endings were probed."}
        </p>
      )}
      {capHit && unchecked.length > 0 && (
        <p className="cap-truth-unchecked">
          <span>Not checked: </span>
          {unchecked.map((tld) => (
            <span key={tld} className="chip-static cap-truth-unchecked-chip">
              .{tld}
            </span>
          ))}
        </p>
      )}
    </div>
  );
}

/** Convenience re-export for callers that import everything from one module. */
export { CURATED_TLDS, MAX_CHECKS };
