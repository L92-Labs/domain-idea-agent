"use client";

import type { CSSProperties } from "react";
import type { BrandColor, BrandMessaging, BrandTypography } from "@/lib/api";
import {
  contrastTextOn,
  isLightHex,
  paletteRole,
} from "@/lib/brand-helpers";

function previewFont(raw: string, fallback: string): string {
  return `'${raw.replace(/["';{}\\]/g, "")}', ${fallback}`;
}

/** Model-authored launch messaging, composed as a realistic homepage preview. */
export function VoiceInUseBlock({
  brandName,
  messaging,
  voice,
  palette,
  typography,
}: {
  brandName: string;
  messaging: BrandMessaging;
  voice: string[];
  palette: BrandColor[];
  typography: BrandTypography;
}) {
  const primary = paletteRole(palette, "primary", "#3d2e24");
  const accent = paletteRole(palette, "accent", "#c75b2a");
  const bg = paletteRole(palette, "bg", "#f6f1e8");
  const surface = paletteRole(palette, "surface", "#fcf9f4");
  const muted = paletteRole(palette, "muted", "#6b5d52");
  const ink = isLightHex(bg) ? primary : "#ffffff";

  return (
    <div
      className="kit-block kit-voice-use"
      style={
        {
          ["--vu-bg"]: bg,
          ["--vu-surface"]: surface,
          ["--vu-ink"]: ink,
          ["--vu-primary"]: primary,
          ["--vu-accent"]: accent,
          ["--vu-muted"]: muted,
          ["--vu-display"]: previewFont(typography.display, "Georgia, serif"),
          ["--vu-body"]: previewFont(typography.body, "var(--sans)"),
        } as CSSProperties
      }
    >
      <div className="kit-block-heading-row">
        <div>
          <h4 className="kit-block-title">Homepage messaging</h4>
          <p className="kit-block-sub">Written with the strategy, not filled in from a template.</p>
        </div>
        <span className="kit-copy-chip">Launch copy</span>
      </div>
      <div
        className="kit-voice-use-card"
        role="group"
        aria-label={`Homepage messaging preview for ${brandName}`}
      >
        <div className="kit-voice-use-nav" aria-hidden="true">
          <span className="kit-voice-use-wordmark">{brandName}</span>
          <span className="kit-voice-use-nav-links">Product&nbsp;&nbsp; Pricing&nbsp;&nbsp; Docs</span>
          <span className="kit-voice-use-nav-cta">{messaging.primaryCta}</span>
        </div>
        <div className="kit-voice-use-body">
          <p className="kit-voice-use-eyebrow">{brandName} · {voice[0]}</p>
          <h5 className="kit-voice-use-hero">{messaging.headline}</h5>
          <p className="kit-voice-use-subhead">{messaging.subheadline}</p>
          <div className="kit-voice-use-ctas">
            <button
              type="button"
              className="kit-voice-use-cta kit-voice-use-cta--primary"
              style={{
                background: primary,
                borderColor: primary,
                color: contrastTextOn(primary),
              }}
              tabIndex={-1}
              aria-hidden="true"
            >
              {messaging.primaryCta}
            </button>
            <button
              type="button"
              className="kit-voice-use-cta kit-voice-use-cta--secondary"
              style={{
                background: "transparent",
                borderColor: muted,
                color: ink,
              }}
              tabIndex={-1}
              aria-hidden="true"
            >
              {messaging.secondaryCta}
            </button>
          </div>
        </div>
        <p className="kit-voice-use-voice-note">
          Voice · {voice.join(" · ")}
        </p>
      </div>
    </div>
  );
}
