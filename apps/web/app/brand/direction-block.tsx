import type { CSSProperties } from "react";
import type { BrandColor, BrandKit } from "@/lib/api";
import { paletteRole } from "@/lib/brand-helpers";

/** A compact creative brief that makes the strategy visible before the tokens. */
export function DirectionBlock({
  name,
  kit,
  palette,
  displayFont,
}: {
  name: string;
  kit: BrandKit;
  palette: BrandColor[];
  displayFont: string;
}) {
  const primary = paletteRole(palette, "primary", "#3d2e24");
  const accent = paletteRole(palette, "accent", "#c75b2a");
  const bg = paletteRole(palette, "bg", "#f6f1e8");
  const surface = paletteRole(palette, "surface", "#fcf9f4");
  const muted = paletteRole(palette, "muted", "#6b5d52");
  const safeFont = displayFont.replace(/["';{}\\]/g, "");

  return (
    <div
      className="kit-direction"
      style={
        {
          ["--direction-primary"]: primary,
          ["--direction-accent"]: accent,
          ["--direction-bg"]: bg,
          ["--direction-surface"]: surface,
          ["--direction-muted"]: muted,
          ["--direction-display"]: `'${safeFont}', Georgia, serif`,
        } as CSSProperties
      }
    >
      <div className="kit-direction-main">
        <p className="kit-direction-kicker">
          Creative direction
          {kit.conceptName && <span>{kit.conceptName}</span>}
        </p>
        <h4 className="kit-direction-tagline">{kit.tagline}</h4>
        <p className="kit-direction-positioning">{kit.positioning}</p>
        <ul className="kit-direction-voice" aria-label="Brand voice">
          {kit.voice.map((attribute) => (
            <li key={attribute}>{attribute}</li>
          ))}
        </ul>
      </div>

      <dl className="kit-direction-strategy">
        <div className="kit-direction-reason">
          <dt>Why {name} works</dt>
          <dd>{kit.nameRationale}</dd>
        </div>
        <div>
          <dt>Built for</dt>
          <dd>{kit.audience}</dd>
        </div>
        <div>
          <dt>The promise</dt>
          <dd>{kit.brandPromise}</dd>
        </div>
      </dl>
    </div>
  );
}
