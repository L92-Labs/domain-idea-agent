import type { LogoStyle } from "@/lib/api";
import { COUNT_OPTIONS, STYLE_OPTIONS, type ConceptCount } from "./types";

/**
 * Style + concept-count controls. Persisted in panel state; either change
 * re-generates the grid (the grid remounts via the parent's `genKey`). The
 * segmented controls reuse the .ra-button affordance so targets stay >=44px.
 */
export function StyleCountControls({
  style,
  count,
  onStyleChange,
  onCountChange,
}: {
  style: LogoStyle;
  count: ConceptCount;
  onStyleChange: (s: LogoStyle) => void;
  onCountChange: (c: ConceptCount) => void;
}) {
  return (
    <div className="brand-controls" role="group" aria-label="Logo style and count">
      <div className="brand-control">
        <span className="brand-control-label" id="logo-style-label">
          Style
        </span>
        <div className="segmented" role="radiogroup" aria-labelledby="logo-style-label">
          {STYLE_OPTIONS.map((opt) => {
            const on = style === opt.value;
            return (
              <button
                key={opt.value}
                type="button"
                role="radio"
                aria-checked={on}
                className="ra-button segmented-item"
                data-on={on}
                onClick={() => onStyleChange(opt.value)}
              >
                {opt.label}
              </button>
            );
          })}
        </div>
      </div>

      <div className="brand-control">
        <span className="brand-control-label" id="logo-count-label">
          Directions
        </span>
        <div className="segmented" role="radiogroup" aria-labelledby="logo-count-label">
          {COUNT_OPTIONS.map((opt) => {
            const on = count === opt;
            return (
              <button
                key={opt}
                type="button"
                role="radio"
                aria-checked={on}
                className="ra-button segmented-item tabular"
                data-on={on}
                onClick={() => onCountChange(opt)}
              >
                {opt}
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
}
