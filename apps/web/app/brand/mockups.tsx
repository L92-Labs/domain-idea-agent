"use client";

import { useMemo, type CSSProperties } from "react";
import type { BrandColor, BrandKitAssets } from "@/lib/api";
import { paletteRole, svgToDataUrl, truncate } from "@/lib/brand-helpers";

/**
 * PHASE 2 — Preview mockups.
 *
 * Three faux artifacts (Business card, App icon, Website header) rendered from
 * the palette + the selected mark. Built with plain CSS/SVG (no images beyond
 * the existing mark data-URL <img>). They make the kit feel REAL — a designer
 * can see how the palette + mark + type compose before committing.
 *
 * Each mockup reads the kit palette via CSS variables set on the section, and
 * reuses the same safe data-URL <img> path as the rest of the panel (the mark
 * SVG never reaches the DOM as markup — only as a base64 image source).
 */
export function MockupsBlock({
  brandName,
  tagline,
  primaryCta,
  palette,
  assets,
}: {
  brandName: string;
  tagline: string;
  primaryCta: string;
  palette: BrandColor[];
  assets: BrandKitAssets;
}) {
  const primary = paletteRole(palette, "primary", "#3d2e24");
  const accent = paletteRole(palette, "accent", "#c75b2a");
  const bg = paletteRole(palette, "bg", "#f6f1e8");
  const surface = paletteRole(palette, "surface", "#fcf9f4");
  const muted = paletteRole(palette, "muted", "#6b5d52");

  // The mark to display in the mockups: prefer the recolored (two-tone) mark so
  // the mockups show off the kit's primary+accent treatment; fall back through
  // mark → mono so a kit with only one variant still renders.
  const markSvg = assets.recoloredMark ?? assets.mark ?? assets.mono;
  const markUrl = useMemo(
    () => (markSvg ? svgToDataUrl(markSvg) : null),
    [markSvg],
  );
  // For the app-icon tile (mark on a colored ground), the INVERSE (solid
  // white) mark is the right asset — the bg tile is the brand color here.
  const inverseUrl = useMemo(
    () => (assets.inverse ? svgToDataUrl(assets.inverse) : null),
    [assets.inverse],
  );

  return (
    <div
      className="kit-block kit-mockups"
      style={
        {
          ["--mk-primary"]: primary,
          ["--mk-accent"]: accent,
          ["--mk-bg"]: bg,
          ["--mk-surface"]: surface,
          ["--mk-muted"]: muted,
        } as CSSProperties
      }
    >
      <h4 className="kit-block-title">Preview mockups</h4>
      <p className="kit-mockups-sub">
        The mark and palette applied to three artifacts — built live from the kit above.
      </p>
      <ul className="kit-mockups-grid" aria-label="Brand preview mockups">
        {/* BUSINESS CARD — palette bg ground, mark + name + tagline, palette
            ink. Pads like a real card (3.5 × 2 aspect). */}
        <li className="kit-mockup kit-mockup--card">
          <div className="kit-mockup-canvas kit-mockup-card-canvas" aria-hidden="true">
            <div className="kit-mockup-card">
              {markUrl && (
                <img
                  src={markUrl}
                  alt=""
                  className="kit-mockup-card-mark"
                  decoding="async"
                />
              )}
              <div className="kit-mockup-card-text">
                <span className="kit-mockup-card-name">{brandName}</span>
                <span className="kit-mockup-card-tagline">
                  {truncate(tagline, 60)}
                </span>
              </div>
              <span className="kit-mockup-card-dot" />
            </div>
          </div>
          <p className="kit-mockup-label">Business card</p>
        </li>

        {/* APP ICON — rounded tile in the brand primary (or accent), with the
            inverse (white) mark centered. Aspect 1:1, rounded corners. */}
        <li className="kit-mockup kit-mockup--appicon">
          <div
            className="kit-mockup-canvas kit-mockup-appicon-canvas"
            aria-hidden="true"
          >
            <div className="kit-mockup-appicon">
              {inverseUrl && (
                <img
                  src={inverseUrl}
                  alt=""
                  className="kit-mockup-appicon-mark"
                  decoding="async"
                />
              )}
            </div>
          </div>
          <p className="kit-mockup-label">App icon</p>
        </li>

        {/* WEBSITE HEADER — full-width bar in the surface/bg color, with the
            mark + wordmark on the left and a nav pill on the right. */}
        <li className="kit-mockup kit-mockup--header">
          <div
            className="kit-mockup-canvas kit-mockup-header-canvas"
            aria-hidden="true"
          >
            <div className="kit-mockup-header">
              <div className="kit-mockup-header-brand">
                {markUrl && (
                  <img
                    src={markUrl}
                    alt=""
                    className="kit-mockup-header-mark"
                    decoding="async"
                  />
                )}
                <span className="kit-mockup-header-wordmark">{brandName}</span>
              </div>
              <div className="kit-mockup-header-nav">
                <span className="kit-mockup-header-nav-item">Product</span>
                <span className="kit-mockup-header-nav-item">Pricing</span>
                <span className="kit-mockup-header-nav-pill">{truncate(primaryCta, 18)}</span>
              </div>
            </div>
          </div>
          <p className="kit-mockup-label">Website header</p>
        </li>
      </ul>
    </div>
  );
}
