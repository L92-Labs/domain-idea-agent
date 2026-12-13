"use client";

import { useState } from "react";
import JSZip from "jszip";
import { Copy, Download } from "lucide-react";
import type { BrandKitAssets } from "@/lib/api";
import { copyText } from "@/lib/actions";
import { downloadText, slugifyName } from "@/lib/brand-helpers";

/**
 * PHASE 2 — ZIP download.
 *
 * Bundles the full kit (tokens.css, tokens.json, brand.md, the 5 SVG exports)
 * into ONE client-side zip via jszip. No backend round-trip — the data is
 * already in the kit response, and zipping in the browser is the cleanest
 * no-backend way to ship the whole kit as a single artifact (§14: minimal
 * deps; jszip is the one justified new dep for this surface).
 *
 * The zip layout is flat + predictable so a designer can unzip into a folder:
 *   <slug>-brand-kit/
 *     tokens.css
 *     tokens.json
 *     brand.md
 *     mark.svg
 *     recolored-mark.svg
 *     mono.svg
 *     inverse.svg
 *     favicon.svg
 */
export function TokensExports({
  name,
  tokensCss,
  tokensJson,
  brandMd,
  assets,
}: {
  name: string;
  tokensCss: string;
  tokensJson: string;
  brandMd?: string;
  assets: BrandKitAssets;
}) {
  const slug = slugifyName(name);
  const [copied, setCopied] = useState<"css" | "json" | null>(null);
  const [zipState, setZipState] = useState<"idle" | "working" | "error">("idle");

  async function copy(which: "css" | "json") {
    const ok = await copyText(which === "css" ? tokensCss : tokensJson);
    if (ok) {
      setCopied(which);
      window.setTimeout(() => setCopied(null), 1800);
    }
  }

  async function downloadZip() {
    setZipState("working");
    try {
      const zip = new JSZip();
      const folder = zip.folder(`${slug}-brand-kit`);
      if (!folder) throw new Error("zip folder could not be created");
      folder.file("tokens.css", tokensCss);
      folder.file("tokens.json", tokensJson);
      if (brandMd && brandMd.trim().length > 0) {
        folder.file("brand.md", brandMd);
      }
      // The 5 deterministic SVG exports. Names are stable + human-readable.
      const svgs: ReadonlyArray<{ key: keyof BrandKitAssets; file: string }> = [
        { key: "mark", file: "mark.svg" },
        { key: "recoloredMark", file: "recolored-mark.svg" },
        { key: "mono", file: "mono.svg" },
        { key: "inverse", file: "inverse.svg" },
        { key: "favicon", file: "favicon.svg" },
      ];
      for (const entry of svgs) {
        const svg = assets[entry.key];
        if (typeof svg === "string" && svg.length > 0) {
          folder.file(entry.file, svg);
        }
      }
      const blob = await zip.generateAsync({ type: "blob" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `${slug}-brand-kit.zip`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      window.setTimeout(() => URL.revokeObjectURL(url), 0);
      setZipState("idle");
    } catch {
      setZipState("error");
      // Reset after a moment so the user can retry.
      window.setTimeout(() => setZipState("idle"), 2400);
    }
  }

  return (
    <div className="kit-block kit-tokens">
      <h4 className="kit-block-title">Design tokens</h4>
      <p className="kit-tokens-sub">
        Ready to paste into a stylesheet or design tool.
      </p>
      <div
        className="kit-tokens-actions"
        role="group"
        aria-label="Design token export actions"
      >
        <button className="ra-button" type="button" onClick={() => copy("css")}>
          <Copy size={14} aria-hidden="true" />
          {copied === "css" ? "Copied" : "Copy tokens.css"}
        </button>
        <button
          className="ra-button"
          type="button"
          onClick={() =>
            downloadText(`${slug}-tokens.css`, tokensCss, "text/css")
          }
        >
          <Download size={14} aria-hidden="true" />
          Download .css
        </button>
        <button className="ra-button" type="button" onClick={() => copy("json")}>
          <Copy size={14} aria-hidden="true" />
          {copied === "json" ? "Copied" : "Copy tokens.json"}
        </button>
        <button
          className="ra-button"
          type="button"
          onClick={() =>
            downloadText(
              `${slug}-tokens.json`,
              tokensJson,
              "application/json",
            )
          }
        >
          <Download size={14} aria-hidden="true" />
          Download .json
        </button>
      </div>
      {/*
        PHASE 2 — Full-kit ZIP. Bundles tokens.css/json + brand.md + the 5 SVG
        exports into ONE client-side archive. The button is disabled while
        zipping is in flight; on error it briefly reads "Failed — retry".
      */}
      <div className="kit-zip-row" role="group" aria-label="Full brand-kit download">
        <button
          className="ra-button kit-zip-button"
          type="button"
          onClick={downloadZip}
          disabled={zipState === "working"}
          aria-live="polite"
        >
          <Download size={14} aria-hidden="true" />
          {zipState === "working"
            ? "Zipping…"
            : zipState === "error"
              ? "Failed — retry"
              : "Download brand kit (.zip)"}
        </button>
        <span className="kit-zip-note">
          tokens · brand.md · 5 SVGs · one file
        </span>
      </div>
    </div>
  );
}
