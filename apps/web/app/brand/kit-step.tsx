"use client";

import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { RefreshCw } from "lucide-react";
import {
  kitWithPalette,
  kitWithTypography,
  patchBrandMdPalette,
  patchBrandMdTypography,
  rederive,
} from "@/lib/brandkit-client";
import type {
  BrandKitResponse,
  BrandPaletteOption,
  BrandTypography,
} from "@/lib/api";
import { PaletteBlock, TypographyBlock } from "./kit-blocks";
import { DirectionBlock } from "./direction-block";
import { PaletteOptionsBlock } from "./palette-options";
import { VoiceInUseBlock } from "./voice-copy";
import { MockupsBlock } from "./mockups";
import { MarkExports } from "./mark-exports";
import { TokensExports } from "./tokens-exports";
import { UsageBlock } from "./usage-block";
import { ErrorCard, KitSkeleton } from "./state-cards";
import { type KitStepState } from "./types";

/**
 * Direction-first brand foundation and application handoff.
 *
 * The free kit starts without a mark and includes strategy, three colorways,
 * type, and launch messaging. `logoStep` renders between the foundation and
 * applied previews so Pro generation never blocks the free identity. SVG assets
 * are added when a mark is selected; palette/type edits re-derive every export.
 *
 * States: idle | loading | success | error | rate-limit.
 *
 * PHASE B — when the LLM authors multiple palette options, the user can pick
 * one; selecting re-derives tokens + assets + mockups CLIENT-SIDE (no round
 * trip), with the default option (option[0]) using the server-supplied values
 * verbatim.
 */
export function KitStep({
  name,
  state,
  data,
  markSvg,
  isPending,
  error,
  refreshNonce,
  onRegenerate,
  onRetry,
  logoStep,
}: {
  name: string;
  state: KitStepState;
  data: BrandKitResponse | undefined;
  /**
   * The currently-selected logo mark. Used to re-derive the deterministic SVG
   * exports CLIENT-SIDE when the user switches palette options (Phase B) — no
   * server round-trip, no LLM, free + instant.
   */
  markSvg?: string;
  isPending: boolean;
  error: unknown;
  refreshNonce: number;
  onRegenerate: () => void;
  onRetry: () => void;
  /** Logo exploration sits between the identity system and its applications. */
  logoStep: ReactNode;
}) {
  // PHASE B — selected palette option id. Defaults to option[0] (the SELECTED
  // default the server set as kit.palette). Reset whenever a fresh kit arrives
  // (different `data` identity) so a regenerate starts at option[0] again.
  const options = data?.paletteOptions ?? [];
  const defaultOptionId = options[0]?.id;
  const [selectedPaletteId, setSelectedPaletteId] = useState<string | null>(null);
  // PHASE 2 — edited typography triple. When non-null, the user has typed /
  // picked a custom font family for at least one role; the panel re-derives
  // tokens + brand.md CLIENT-SIDE so the zip stays in sync. Reset on every
  // fresh kit (different `data` identity) so a regenerate starts from the
  // LLM-authored typography again.
  const [editedTypography, setEditedTypography] = useState<BrandTypography | null>(null);
  // Track which data identity we last synced against so a new kit (regenerate,
  // refine re-derive) re-pins the selection to option[0] AND clears local
  // typography edits.
  const lastDataRef = useRef<BrandKitResponse | undefined>(undefined);
  useEffect(() => {
    if (data !== lastDataRef.current) {
      lastDataRef.current = data;
      setSelectedPaletteId(null);
      setEditedTypography(null);
    }
  }, [data]);
  // Effective option: the SELECTED one if it still exists, else option[0].
  const selectedOption: BrandPaletteOption | undefined = useMemo(() => {
    if (options.length === 0) return undefined;
    const byId = options.find((o) => o.id === selectedPaletteId);
    return byId ?? options[0];
  }, [options, selectedPaletteId]);

  if (state === "loading") {
    return (
      <>
        <section className="brand-section kit-section" aria-labelledby="kit-step-title">
          <p className="panel-kicker">Building the foundation</p>
          <h3 id="kit-step-title" className="brand-section-title">
            Shaping your brand direction
          </h3>
          <p className="brand-section-sub">
            Strategy, color, typography, and launch copy — authored as one system.
          </p>
          <p className="sr-only" role="status" aria-live="polite">
            Authoring your brand strategy, palette, typography, and messaging.
          </p>
          <KitSkeleton />
        </section>
        {logoStep}
      </>
    );
  }

  if (state === "rate-limit") {
    return (
      <>
        <ErrorCard kind="rate-limit" error={error} onRetry={onRetry} context="kit" />
        {logoStep}
      </>
    );
  }

  if (state === "error") {
    // 503 kit-unavailable is the canonical fail-closed state (binding §14).
    return (
      <>
        <ErrorCard kind="provider" error={error} onRetry={onRetry} context="kit" />
        {logoStep}
      </>
    );
  }

  if (state !== "success" || !data) return <>{logoStep}</>;

  // PHASE B + PHASE 2 — re-derive tokens + assets + brand.md CLIENT-SIDE when
  // the user picks a non-default palette option OR edits typography. The
  // default state (option[0] + LLM-authored typography) uses the server-
  // supplied values verbatim (byte-identical, no client recompute).
  // `defaultOptionId === data.paletteOptions[0]?.id` is invariant under the
  // server contract, so this comparison is safe.
  const usingDefaultPalette =
    !selectedOption || !defaultOptionId || selectedOption.id === defaultOptionId;
  const hasEdits = !usingDefaultPalette || editedTypography !== null;

  // Compose the EFFECTIVE kit: apply palette option first (Phase B), then any
  // typography edits (Phase 2). Pure-data transform — no re-derive here. Kept
  // as a plain const (not useMemo) so we don't introduce a hook AFTER the early
  // returns above (Rules of Hooks). The composition is cheap (two object
  // spreads) so memoizing would not buy meaningful wins.
  let effectiveKit = data.kit;
  if (!usingDefaultPalette && selectedOption) {
    effectiveKit = kitWithPalette(effectiveKit, selectedOption);
  }
  if (editedTypography) {
    effectiveKit = kitWithTypography(effectiveKit, editedTypography);
  }

  const recomputed = hasEdits
    ? rederive({
        name,
        kit: effectiveKit,
        ...(markSvg ? { markSvg } : {}),
      })
    : null;
  const effectivePalette = effectiveKit.palette;
  const effectiveTypography: BrandTypography =
    editedTypography ?? data.kit.typography;
  const effectiveTokensCss = recomputed?.tokensCss ?? data.tokensCss;
  const effectiveTokensJson = recomputed?.tokensJson ?? data.tokensJson;
  const effectiveAssets = recomputed?.assets ?? (markSvg ? data.assets : {});
  // Keep the markdown handoff in sync with local palette and typography edits.
  let effectiveBrandMd = data.brandMd;
  if (!usingDefaultPalette && selectedOption && effectiveBrandMd) {
    effectiveBrandMd = patchBrandMdPalette(effectiveBrandMd, effectivePalette);
  }
  if (editedTypography && effectiveBrandMd) {
    effectiveBrandMd = patchBrandMdTypography(effectiveBrandMd, editedTypography);
  }
  const hasMarkAssets = Boolean(
    effectiveAssets.recoloredMark ?? effectiveAssets.mark ?? effectiveAssets.mono,
  );

  return (
    <>
      <section className="brand-section kit-section" aria-labelledby="kit-step-title">
        <div className="brand-section-head">
          <div>
            <p className="panel-kicker">01 · The foundation</p>
            <h3 id="kit-step-title" className="brand-section-title">
              A direction, not just a color palette
            </h3>
            <p className="brand-section-sub">
              Strategy, identity, and launch copy for <strong>{name}</strong>
            </p>
          </div>
          <button
            className="text-button"
            type="button"
            onClick={onRegenerate}
            disabled={isPending}
            title="Author a different strategy, palette, typography, and messaging system"
          >
            <RefreshCw size={14} aria-hidden="true" />
            New direction
          </button>
        </div>

        <DirectionBlock
          name={name}
          kit={data.kit}
          palette={effectivePalette}
          displayFont={effectiveTypography.display}
        />

        {options.length >= 2 && selectedOption && (
          <PaletteOptionsBlock
            options={options}
            selectedId={selectedOption.id}
            onSelect={(id) => setSelectedPaletteId(id)}
          />
        )}

        <div className="kit-grid kit-grid--foundations">
          <PaletteBlock palette={effectivePalette} />
          <TypographyBlock
            typography={effectiveTypography}
            brandName={name}
            bodySample={data.kit.messaging.subheadline}
            onChangeTypography={(next) => setEditedTypography(next)}
          />
        </div>
        {refreshNonce > 0 && (
          <p className="kit-variation-note" role="status">
            Direction <span className="tabular">{refreshNonce + 1}</span>
          </p>
        )}
      </section>

      {logoStep}

      <section className="brand-section kit-application" aria-labelledby="kit-application-title">
        <div className="brand-section-head">
          <div>
            <p className="panel-kicker">03 · Put it to work</p>
            <h3 id="kit-application-title" className="brand-section-title">
              Ready for the first launch
            </h3>
            <p className="brand-section-sub">
              Real homepage copy, practical previews, and files you can hand to a builder.
            </p>
          </div>
        </div>
        <VoiceInUseBlock
          brandName={name}
          messaging={data.kit.messaging}
          voice={data.kit.voice}
          palette={effectivePalette}
          typography={effectiveTypography}
        />
        {hasMarkAssets && (
          <MockupsBlock
            brandName={name}
            tagline={data.kit.tagline}
            primaryCta={data.kit.messaging.primaryCta}
            palette={effectivePalette}
            assets={effectiveAssets}
          />
        )}
        <MarkExports name={name} assets={effectiveAssets} />
        <TokensExports
          name={name}
          tokensCss={effectiveTokensCss}
          tokensJson={effectiveTokensJson}
          brandMd={effectiveBrandMd}
          assets={effectiveAssets}
        />
        {hasMarkAssets && <UsageBlock usage={data.usage} />}
      </section>
    </>
  );
}
