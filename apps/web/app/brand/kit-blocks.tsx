"use client";

import { useEffect } from "react";
import type { BrandColor, BrandTypography } from "@/lib/api";
import { contrastRatio, paletteRole, sanitizeGoogleFontFamily } from "@/lib/brand-helpers";

/**
 * Inner kit blocks rendered inside KitStep: palette, typography, tagline,
 * voice, positioning. Each is a self-contained presentational component with
 * no panel-state dependencies — KitStep composes them with the EFFECTIVE
 * palette/typography (option-aware, so PHASE B palette switching re-tones
 * every block live).
 */

const PALETTE_ROLE_LABEL: Record<BrandColor["role"], string> = {
  primary: "Primary ink",
  accent: "Accent",
  bg: "Background",
  surface: "Surface",
  muted: "Muted text",
};

export function PaletteBlock({ palette }: { palette: BrandColor[] }) {
  const bg = paletteRole(palette, "bg", "#efeee8");
  return (
    <div className="kit-block kit-palette">
      <div className="kit-block-heading-row">
        <div>
          <h4 className="kit-block-title">Color roles</h4>
          <p className="kit-block-sub">A functional palette with text contrast made visible.</p>
        </div>
      </div>
      <ul className="kit-swatches">
        {palette.map((color) => {
          const showContrast = color.role === "primary" || color.role === "muted";
          const ratio = showContrast ? contrastRatio(color.hex, bg) : null;
          const passes = ratio !== null && ratio >= 4.5;
          return (
            <li
              key={color.role}
              className="kit-swatch"
              style={{ ["--swatch" as string]: color.hex }}
            >
              <span className="kit-swatch-chip" aria-hidden="true" />
              <div className="kit-swatch-meta">
                <div className="kit-swatch-head">
                  <strong>{PALETTE_ROLE_LABEL[color.role]}</strong>
                  <code className="tabular">{color.hex}</code>
                </div>
                {color.name && <span className="kit-swatch-name">{color.name}</span>}
                {color.rationale && (
                  <p className="kit-swatch-rationale">{color.rationale}</p>
                )}
                {ratio !== null && (
                  <span
                    className="kit-swatch-contrast"
                    data-pass={passes}
                    title={`${ratio.toFixed(1)}:1 contrast against the background${passes ? ", passes WCAG AA for normal text" : ", below the 4.5:1 target for normal text"}`}
                  >
                    {passes ? "AA" : "Review"} · {ratio.toFixed(1)}:1
                  </span>
                )}
              </div>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

/**
 * PHASE 2 — Typography specimen with REAL font previews.
 *
 * Injects a `<link rel="stylesheet">` per kit font (display / body / mono) so
 * the specimen renders in the actual typeface Google Fonts serves, not just
 * the font NAME in the default UI font. Each row shows the family name, a
 * sized specimen (the brand name + a pangram-ish sample), and the role label.
 *
 * Loading is client-side + best-effort: if the LLM emits a family Google
 * Fonts does not serve (or the network blocks fonts.googleapis.com), the
 * `<link>` 404s and the specimen falls back to the app's sans/mono stack —
 * the panel still renders, just in the fallback face.
 *
 * Implementation notes:
 *   - The link is created imperatively in `document.head` (not JSX) because
 *     App Router does not always hoist `<link>` from a client component
 *     reliably, and we want strict control over the URL we emit.
 *   - The loader is idempotent: a `data-brand-font` marker keyed by the
 *     sanitized family prevents duplicate links on re-render. Cleanup on
 *     unmount removes only the links THIS mount created.
 *   - The font-family CSS value is `'<raw>', <fallback>` — quoted per CSS
 *     spec for multi-word families, with the app's sans/mono as the fallback.
 *
 * PHASE 2 — EDITABLE TYPOGRAPHY: when `onChangeTypography` is supplied, the
 * font family name on each row becomes an editable text input backed by a
 * `<datalist>` of curated professional Google Fonts (Inter, Sora, DM Sans,
 * Fraunces, JetBrains Mono, …). Free-text entry is also allowed so the user
 * can type any family name. Each keystroke updates the local kit.typography
 * and the panel re-derives tokens + brand.md (see KitStep). The Google Fonts
 * `<link>` reacts to the new family automatically (idempotent — old families
 * stay loaded, new families load on demand).
 */
const FONT_SUGGESTIONS: ReadonlyArray<string> = [
  // — Sans-serif (UI/body) —
  "Inter", "Roboto", "Open Sans", "Lato", "Montserrat", "Poppins", "Nunito",
  "Raleway", "Ubuntu", "Rubik", "DM Sans", "Work Sans", "Manrope", "Sora",
  "Plus Jakarta Sans", "Outfit", "Geist", "Hanken Grotesk", "Onest", "Be Vietnam Pro",
  "Figtree", "Mona Sans", "Public Sans", "Lexend", "Schibsted Grotesk",
  "Krub", "Mukti", "Mulish", "Barlow", "Barlow Condensed", "Heebo", "Rubik",
  "Bricolage Grotesque", "Cabin", "Karla", "Hind", "Titillium Web", "Mada",
  "Familjen Grotesk", "Anybody", "Archivo", "Archivo Narrow", "Oswald",
  "Assistant", "Libre Franklin", "Saira", "Saira Condensed", "IBM Plex Sans",
  "Ysabeau", "Golos Text", "Geologica", "Roboto Flex",
  // — Serif (editorial/display) —
  "Fraunces", "Newsreader", "Playfair Display", "Merriweather", "Lora",
  "Source Serif 4", "Crimson Pro", "Libre Caslon Text", "Domine", "Literata",
  "Bodoni Moda", "Spectral", "Cormorant", "Cormorant Garamond", "EB Garamond",
  "Noto Serif", "Zilla Slab", "Roboto Slab", "Arvo", "Vollkorn", "Lusitana",
  // — Monospace —
  "JetBrains Mono", "IBM Plex Mono", "Fira Code", "Space Mono", "Roboto Mono",
  "Source Code Pro", "Geist Mono", "Ubuntu Mono", "Spline Sans Mono",
  "Red Hat Mono", "Cousine", "Anonymous Pro",
  // — Display/expressive —
  "Space Grotesk", "Bebas Neue", "Anton", "Archivo Black", "Alfa Slab One",
  "Righteous", "Comfortaa", "Quicksand", "Pacifico", "Caveat", "Lobster",
  "Dancing Script", "Permanent Marker", "Sacramento", "Satisfy",
];

// Shared datalist id so all three rows reference the same suggestion list.
const TYPE_SUGGESTIONS_ID = "kit-type-font-suggestions";

export function TypographyBlock({
  typography,
  brandName,
  bodySample,
  onChangeTypography,
}: {
  typography: BrandTypography;
  brandName: string;
  bodySample?: string;
  /**
   * Optional. When provided, the font family name on each row becomes an
   * editable text input (with a curated suggestion list). Each edit fires
   * `onChangeTypography` with the FULL updated typography triple so the panel
   * can re-derive tokens + brand.md.
   */
  onChangeTypography?: (next: BrandTypography) => void;
}) {
  // Load each unique family once. The effect owns the links it creates so it
  // can revoke them on unmount; persistent re-renders are no-ops via the
  // idempotency marker. When the user edits a font name, `families` changes
  // and the new family's link is appended (old family links persist — they
  // are keyed by family name so duplicates are never created).
  useEffect(() => {
    if (typeof document === "undefined") return;
    const created: HTMLLinkElement[] = [];
    for (const family of new Set([typography.display, typography.body, typography.mono])) {
      const familyParam = sanitizeGoogleFontFamily(family);
      if (!familyParam) continue;
      const marker = `brand-font-${familyParam.toLowerCase()}`;
      if (document.head.querySelector(`link[data-brand-font="${marker}"]`)) continue;
      const link = document.createElement("link");
      link.setAttribute("data-brand-font", marker);
      link.rel = "stylesheet";
      // css2 endpoint: weights 400/500/600/700 cover the specimen + the
      // mockups/voice samples below. display=swap means text paints
      // immediately in the fallback and swaps once the webfont arrives.
      link.href = `https://fonts.googleapis.com/css2?family=${familyParam}:wght@400;500;600;700&display=swap`;
      document.head.appendChild(link);
      created.push(link);
    }
    return () => {
      for (const link of created) link.remove();
    };
  }, [typography.display, typography.body, typography.mono]);

  return (
    <div className="kit-block kit-typography">
      <h4 className="kit-block-title">Typography</h4>
      {/*
        PHASE 2 — shared `<datalist>` for the curated suggestion list. Rendered
        once here so every editable font row can reference it via `list=`. HTML5
        datalist is accessible by default (keyboard + screen-reader friendly)
        and adds no dependency.
      */}
      {onChangeTypography && (
        <datalist id={TYPE_SUGGESTIONS_ID}>
          {FONT_SUGGESTIONS.map((f) => (
            <option key={f} value={f} />
          ))}
        </datalist>
      )}
      <dl className="kit-type-specimen">
        <TypeRow
          role="display"
          name={typography.display}
          brandName={brandName}
          editable={Boolean(onChangeTypography)}
          onChange={(next) =>
            onChangeTypography?.({ ...typography, display: next })
          }
        />
        <TypeRow
          role="body"
          name={typography.body}
          brandName={brandName}
          sample={bodySample}
          editable={Boolean(onChangeTypography)}
          onChange={(next) =>
            onChangeTypography?.({ ...typography, body: next })
          }
        />
        <TypeRow
          role="mono"
          name={typography.mono}
          brandName={brandName}
          editable={Boolean(onChangeTypography)}
          onChange={(next) =>
            onChangeTypography?.({ ...typography, mono: next })
          }
        />
      </dl>
      {typography.rationale && (
        <p className="kit-type-rationale">{typography.rationale}</p>
      )}
    </div>
  );
}

/**
 * One typography specimen row. Renders the family NAME in the default UI font
 * (so it stays legible regardless of font-load success) and a sized SAMPLE in
 * the actual kit font (so the user sees what the typeface looks like in
 * product copy). Falls back to the app's sans/mono stack when the webfont
 * is unavailable or still loading.
 *
 * PHASE 2 — when `editable` is true, the NAME becomes a text input bound to a
 * shared `<datalist>` of curated Google Fonts. Free-text entry is allowed so
 * the user can type any family name; the panel re-derives tokens on every
 * change.
 */
function TypeRow({
  role,
  name,
  brandName,
  sample: sampleOverride,
  editable,
  onChange,
}: {
  role: "display" | "body" | "mono";
  name: string;
  brandName: string;
  sample?: string;
  editable?: boolean;
  onChange?: (next: string) => void;
}) {
  // Quote the family so multi-word names parse as one token in CSS.
  const fallback = role === "mono" ? "var(--mono)" : "var(--sans)";
  const family = `'${name.replace(/'/g, "")}', ${fallback}`;
  const sample = sampleOverride ?? (
    role === "display"
      ? brandName
      : role === "body"
        ? `${brandName} — built for teams that ship.`
        : `${brandName.toLowerCase().replace(/\s+/g, "-")}.config.ts`
  );
  return (
    <div className={`kit-type-row kit-type-${role}`}>
      <dt>{role}</dt>
      <dd>
        {editable ? (
          <input
            className="kit-type-input"
            type="text"
            value={name}
            list={TYPE_SUGGESTIONS_ID}
            onChange={(e) => onChange?.(e.target.value)}
            maxLength={80}
            placeholder="Any Google Font (e.g. Roboto, Lora, Bebas Neue…)"
            spellCheck={false}
            autoComplete="off"
            aria-label={`${role} font family`}
            // `defaultValue`-less controlled input: we want every keystroke to
            // fire onChange so the specimen + tokens re-derive live.
          />
        ) : (
          <span className="kit-type-name">{name}</span>
        )}
        <span
          className={`kit-type-sample kit-type-sample--${role}`}
          style={{ fontFamily: family }}
        >
          {sample}
        </span>
      </dd>
    </div>
  );
}

export function TaglineBlock({ tagline }: { tagline: string }) {
  return (
    <div className="kit-block kit-tagline">
      <h4 className="kit-block-title">Tagline</h4>
      <p className="kit-tagline-text">“{tagline}”</p>
    </div>
  );
}

export function VoiceBlock({ voice }: { voice: string[] }) {
  return (
    <div className="kit-block kit-voice">
      <h4 className="kit-block-title">Voice</h4>
      <ul className="kit-voice-chips">
        {voice.map((attribute) => (
          <li key={attribute} className="kit-voice-chip">
            {attribute}
          </li>
        ))}
      </ul>
    </div>
  );
}

export function PositioningBlock({ positioning }: { positioning: string }) {
  return (
    <div className="kit-block kit-positioning">
      <h4 className="kit-block-title">Positioning</h4>
      <p className="kit-positioning-text">{positioning}</p>
    </div>
  );
}
