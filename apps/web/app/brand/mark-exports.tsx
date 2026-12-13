"use client";

import { useMemo } from "react";
import { Download } from "lucide-react";
import type { BrandKitResponse } from "@/lib/api";
import { downloadText, slugifyName, svgToDataUrl } from "@/lib/brand-helpers";

/**
 * Deterministic SVG exports (recolored mark, mono, inverse, favicon tile).
 * Each is rendered via the SAME sandboxed data-URL <img> path as the logo
 * candidates — these are deterministic transforms of the selected mark, but
 * they are still SVG text, so the safe-render rule applies uniformly.
 */
export function MarkExports({
  name,
  assets,
}: {
  name: string;
  assets: BrandKitResponse["assets"];
}) {
  const variants = [
    { key: "mark", label: "Original mark", svg: assets.mark },
    { key: "recoloredMark", label: "Recolored mark", svg: assets.recoloredMark },
    { key: "mono", label: "Monochrome", svg: assets.mono },
    { key: "inverse", label: "Inverse", svg: assets.inverse },
    { key: "favicon", label: "Favicon tile", svg: assets.favicon },
  ].filter((v): v is { key: string; label: string; svg: string } =>
    Boolean(v.svg),
  );

  if (variants.length === 0) return null;
  const slug = slugifyName(name);

  return (
    <div className="kit-block kit-marks">
      <h4 className="kit-block-title">Mark variants</h4>
      <ul className="kit-marks-grid">
        {variants.map((variant) => (
          <MarkVariantCard
            key={variant.key}
            variant={variant.key}
            label={variant.label}
            svg={variant.svg}
            downloadName={`${slug}-${variant.key}.svg`}
          />
        ))}
      </ul>
    </div>
  );
}

function MarkVariantCard({
  variant,
  label,
  svg,
  downloadName,
}: {
  variant: string;
  label: string;
  svg: string;
  downloadName: string;
}) {
  const dataUrl = useMemo(() => svgToDataUrl(svg), [svg]);
  return (
    <li className="kit-mark-card" data-variant={variant}>
      <div className="kit-mark-canvas">
        <img
          src={dataUrl}
          alt={`${label} preview`}
          className="kit-mark-img"
          decoding="async"
        />
      </div>
      <div className="kit-mark-foot">
        <span className="kit-mark-label">{label}</span>
        <button
          className="text-button"
          type="button"
          onClick={() => downloadText(downloadName, svg, "image/svg+xml")}
          aria-label={`Download ${label} as SVG`}
        >
          <Download size={14} aria-hidden="true" />
          Download
        </button>
      </div>
    </li>
  );
}
