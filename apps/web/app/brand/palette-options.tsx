import type { BrandPaletteOption } from "@/lib/api";

/** Selectable colorways; the outer group preserves radio + list semantics. */
export function PaletteOptionsBlock({
  options,
  selectedId,
  onSelect,
}: {
  options: BrandPaletteOption[];
  selectedId: string;
  onSelect: (id: string) => void;
}) {
  return (
    <div className="kit-block kit-palette-options">
      <h4 className="kit-block-title">Choose your colorway</h4>
      <p className="kit-palette-options-sub">
        {options.length} expressions of the same direction. Your choice updates every preview and export.
      </p>
      <div role="radiogroup" aria-label="Palette options">
        <ul className="kit-palette-options-list">
          {options.map((opt) => {
            const isSelected = opt.id === selectedId;
            return (
              <li key={opt.id}>
                <button
                  type="button"
                  role="radio"
                  aria-checked={isSelected}
                  className={`kit-palette-option${isSelected ? " kit-palette-option--selected" : ""}`}
                  data-selected={isSelected}
                  onClick={() => onSelect(opt.id)}
                  aria-label={`Use palette ${opt.label}`}
                >
                  <span className="kit-palette-option-swatches" aria-hidden="true">
                    {opt.palette.map((c) => (
                      <span
                        key={c.role}
                        className="kit-palette-option-swatch"
                        style={{ ["--swatch" as string]: c.hex }}
                        title={`${c.role} ${c.hex}`}
                      />
                    ))}
                  </span>
                  <span className="kit-palette-option-meta">
                    <span className="kit-palette-option-label">{opt.label}</span>
                    {opt.rationale && (
                      <span className="kit-palette-option-rationale">{opt.rationale}</span>
                    )}
                  </span>
                  <span className="kit-palette-option-mark" aria-hidden="true">
                    {isSelected ? "✓ Selected" : "Choose colorway"}
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      </div>
    </div>
  );
}
