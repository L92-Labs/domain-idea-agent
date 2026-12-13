"use client";

import { ArrowRight } from "lucide-react";

/**
 * M2.5 — "Find more clean names" follow-up action.
 *
 * Rendered after a professional-ready search returns a `findMore` affordance.
 * The avoid-list shows which candidates the bounded loop rejected (with their
 * one-line reasons) so the user can see what was tried; clicking the action
 * runs another search with `findMore.instruction` appended to the idea, in the
 * same mode, and clears the current direction (so the new instruction wins).
 *
 * The action is per-search, not per-result, because the avoidance signal is a
 * property of the loop as a whole.
 */
export function FindMore({
  instruction,
  avoid,
  canSearch,
  onFindMore,
}: {
  instruction: string;
  avoid: ReadonlyArray<{ name: string; reason: string }>;
  canSearch: boolean;
  onFindMore: () => void;
}) {
  if (!instruction) return null;

  return (
    <section className="find-more" aria-labelledby="find-more-title">
      <div className="find-more-head">
        <div>
          <p className="panel-kicker">Want a different angle?</p>
          <h2 id="find-more-title">Find more clean names</h2>
          <p className="find-more-instruction">
            We&apos;ll search again with: <strong>“{instruction}”</strong>
          </p>
        </div>
        <button
          className="find-more-cta"
          type="button"
          onClick={onFindMore}
          disabled={!canSearch}
        >
          Run a fresh pass
          <ArrowRight size={16} aria-hidden="true" />
        </button>
      </div>
      {avoid.length > 0 && (
        <details className="find-more-avoid">
          <summary>
            Names we tried and set aside{" "}
            <span className="tabular">({avoid.length})</span>
          </summary>
          <ul className="avoid-list">
            {avoid.map((entry) => (
              <li key={entry.name} className="avoid-item">
                <span className="avoid-name">{entry.name}</span>
                <span className="avoid-reason">{entry.reason}</span>
              </li>
            ))}
          </ul>
        </details>
      )}
    </section>
  );
}
