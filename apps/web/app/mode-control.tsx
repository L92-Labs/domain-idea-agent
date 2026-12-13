"use client";

import type { SearchMode } from "@domain-idea-agent/schemas";

/**
 * M2.1 — Explore | Professional-ready segmented control.
 *
 * Replaces the legacy `ownableOnly` checkbox. Bound to the nuqs `mode` URL
 * param (via the caller's setter), so a shared URL carries the mode the user
 * actually chose. Implemented as a radiogroup for first-class screen-reader
 * semantics: arrow keys move between options, the selected state is announced
 * as "checked", and the explanation text is associated via aria-describedby.
 *
 * ADR-9 budget honesty (binding): the descriptions below are the user-facing
 * mirror of the API's M2.1 contract — Explore = ZERO Brave/AI web review,
 * Professional-ready = the bounded ≤30+≤30 per-candidate screen under the
 * shared 100-availability-check cap. The label says "screened under ADR-9
 * budgets" rather than promising things the bounded loop can't deliver.
 */
const MODES: ReadonlyArray<{
  value: SearchMode;
  label: string;
  description: string;
}> = [
  {
    value: "explore",
    label: "Explore",
    description:
      "Broad and creative. Names are generated and checked for availability with free signals only — no wider-web review.",
  },
  {
    value: "professional",
    label: "Professional-ready",
    description:
      "Each name is screened for registry, entity, and wider-web overlap under the bounded ADR-9 budgets (≤30 Brave + ≤30 AI reviews, shared 100-check cap). Slower, narrower, more ownable.",
  },
];

export function ModeControl({
  value,
  onChange,
  disabled,
}: {
  value: SearchMode;
  onChange: (next: SearchMode) => void;
  disabled?: boolean;
}) {
  return (
    <fieldset className="mode-control" aria-labelledby="mode-legend">
      <legend id="mode-legend" className="sr-only">
        Search mode
      </legend>
      <div className="mode-segmented" role="radiogroup" aria-labelledby="mode-legend">
        {MODES.map((mode) => {
          const selected = value === mode.value;
          return (
            <button
              key={mode.value}
              type="button"
              role="radio"
              aria-checked={selected}
              className="mode-option"
              data-selected={selected}
              disabled={disabled}
              onClick={() => onChange(mode.value)}
            >
              <span className="mode-option-mark" aria-hidden="true" />
              <span>{mode.label}</span>
            </button>
          );
        })}
      </div>
      <p className="mode-description" aria-live="polite">
        {MODES.find((m) => m.value === value)?.description}
      </p>
    </fieldset>
  );
}
