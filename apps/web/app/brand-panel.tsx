"use client";

import { useEffect, useRef, useState } from "react";
import { useMutation } from "@tanstack/react-query";
import {
  deriveBrandKit,
  refineLogo,
  type LogoCandidate,
  type LogoResponse,
  type LogoStyle,
} from "@/lib/api";
import { refinePaletteFromKit } from "@/lib/brand-helpers";
import { StepIndicator } from "./brand/step-indicator";
import { AvailabilityStrip } from "./brand/availability-strip";
import { LogoStep } from "./brand/logo-step";
import { KitStep } from "./brand/kit-step";
import {
  computeLogoAggregate,
  kitStateFor,
  pickAggregateError,
  type ConceptCount,
  type SlotStatus,
} from "./brand/types";

/**
 * Brand panel — direction-first identity builder.
 *
 * On mount the free Kimi brand-kit call authors strategy, naming rationale,
 * audience, promise, three colorways, typography, voice, and homepage messaging.
 * Recraft logo candidates start in parallel and remain optional/Pro-gated, so a
 * 403 never hides the complete identity or its exports. Selecting a mark later
 * reuses the cached kit and only re-derives deterministic SVG assets.
 *
 * Layout: foundation → optional visual mark → applied messaging/mockups/exports.
 * Each generation surface keeps its own idle/loading/success/error state. Logo
 * concepts still generate progressively, one request per direction in parallel.
 *
 * SAFE SVG RENDERING (binding, audited): every model/LLM SVG output is
 * rendered through `<img src="data:image/svg+xml;base64,...">`. The data: URL
 * is same-origin and non-executable — the browser renders it as a static
 * image, so any <script> tags or event handlers inside an untrusted SVG
 * CANNOT run. There is no `dangerouslySetInnerHTML` anywhere in the panel or
 * its sub-components (see the audit comment at the bottom).
 *
 * This file is the lean orchestrator — it owns the cross-step state
 * (selection, refine overrides, kit mutation, aggregate-failure detection)
 * and delegates rendering to the step components under ./brand/.
 */

export function BrandPanel({
  name,
  idea,
  tld,
}: {
  name: string;
  idea: string;
  /** Best free TLD threaded from a result row's Brand deep link (no leading
   * dot). Empty/absent for a hand-typed name — the panel just renders without
   * a pinned ending in that case. */
  tld?: string;
}) {
  // PHASE 2 controls (persisted in panel state). Changing `style` re-authors
  // every concept prompt (new svgs); changing `count` adds/removes slots (the
  // shared concepts stay cache-identical). Both remount the grid via `genKey`.
  const [style, setStyle] = useState<LogoStyle>("minimal");
  const [count, setCount] = useState<ConceptCount>(3);

  // STEP 1 — selection. `selectedIndex` identifies which concept slot the user
  // picked; `selectedSvg`/`selectedChecksum` are the EFFECTIVE mark (refined
  // override if present, else the slot's own candidate) and drive the kit.
  const [selectedIndex, setSelectedIndex] = useState<number | null>(null);
  const [selectedSvg, setSelectedSvg] = useState<string | null>(null);
  const [selectedChecksum, setSelectedChecksum] = useState<string | null>(null);

  // Per-slot refine overrides (Pro polish). Keyed by slot index so the refined
  // mark stays associated with its concept even if the user re-selects later.
  const [refinedByIndex, setRefinedByIndex] = useState<Record<number, LogoCandidate>>({});

  // Per-slot status map (progressive aggregate). Lets the panel detect the
  // "every concept failed" terminal state and render ONE friendly block instead
  // of N error cards. `errorsByIndex` carries one representative error per slot
  // for the aggregate classifier.
  const [statusByIndex, setStatusByIndex] = useState<Record<number, SlotStatus>>({});
  const [errorsByIndex, setErrorsByIndex] = useState<Record<number, unknown>>({});

  // Bumping `regenNonce` remounts the grid (full re-fire of every slot) — used
  // by the aggregate "Try again" and the panel-level "Regenerate marks".
  const [regenNonce, setRegenNonce] = useState(0);

  const [refreshNonce, setRefreshNonce] = useState(0);

  // Per-slot regenerate nonce (ConceptSlot reads its own to re-fire without
  // remounting the whole grid).
  const [slotRegenNonce, setSlotRegenNonce] = useState<Record<number, number>>({});

  // STEP 2 — KIT derivation. The mutationFn takes the explicit args so the
  // closure stays correct regardless of which render scheduled the call.
  const kitMutation = useMutation({
    mutationFn: (vars: { markSvg?: string; nonce: number }) =>
      deriveBrandKit({
        name,
        idea,
        ...(vars.markSvg ? { markSvg: vars.markSvg } : {}),
        refreshNonce: vars.nonce,
      }),
  });

  // Direction comes first and is available without Pro. Start the free kit
  // immediately; selecting a paid mark later only re-derives its asset bundle.
  const kitStarted = useRef(false);
  useEffect(() => {
    if (kitStarted.current) return;
    kitStarted.current = true;
    kitMutation.mutate({ nonce: 0 });
  }, [kitMutation.mutate]);

  // Refine mutation (Pro, opt-in). Fired from the selected slot's "Refine mark"
  // button. On success the refined candidate replaces the selected slot's
  // display AND re-derives the kit so deterministic exports match the new mark.
  const refineMutation = useMutation({
    mutationFn: (vars: { markSvg: string }) => {
      // The kit palette (primary + accent) is applied as Recraft colors when
      // available; otherwise the mark is refined monochrome. Computed at call
      // time so a kit that resolves between clicks is picked up.
      const palette = refinePaletteFromKit(kitMutation.data?.kit);
      return refineLogo({
        name,
        markSvg: vars.markSvg,
        ...(palette ? { palette } : {}),
      });
    },
  });

  // Reset selection + per-slot state when the prompt-changing inputs change
  // (name or style). Count changes keep selection because shared concept
  // prompts are cache-identical, so the previously selected card re-resolves
  // with the same checksum.
  const promptKey = `${name}|${style}`;
  const prevPromptKey = useRef(promptKey);
  useEffect(() => {
    if (prevPromptKey.current !== promptKey) {
      prevPromptKey.current = promptKey;
      setSelectedIndex(null);
      setSelectedSvg(null);
      setSelectedChecksum(null);
      setRefinedByIndex({});
      setStatusByIndex({});
      setErrorsByIndex({});
    }
  }, [promptKey]);

  function handleSlotStatus(index: number, status: SlotStatus, error: unknown) {
    setStatusByIndex((prev) => ({ ...prev, [index]: status }));
    setErrorsByIndex((prev) => {
      if (status === "error" && error) return { ...prev, [index]: error };
      // Drop a stale error once the slot moves out of the error state.
      if (!(status === "error")) {
        const next = { ...prev };
        delete next[index];
        return next;
      }
      return prev;
    });
  }

  function selectCandidate(index: number, candidate: LogoCandidate) {
    setSelectedIndex(index);
    setSelectedSvg(candidate.svg);
    setSelectedChecksum(candidate.checksum);
    setRefreshNonce(0);
    kitMutation.mutate({ markSvg: candidate.svg, nonce: 0 });
  }

  function regenerateSlot(index: number) {
    // Clear any refine override for this slot so regeneration shows the fresh
    // underlying concept, then re-fire by bumping that slot's nonce.
    setRefinedByIndex((prev) => {
      if (!(index in prev)) return prev;
      const next = { ...prev };
      delete next[index];
      return next;
    });
    setSlotRegenNonce((prev) => ({ ...prev, [index]: (prev[index] ?? 0) + 1 }));
    // If the regenerated slot was the selected one, the selection now points at
    // a mark that is about to be replaced. Clear selection so the kit does not
    // dangle off a transient svg; the user re-selects once it resolves.
    if (selectedIndex === index) {
      setSelectedIndex(null);
      setSelectedSvg(null);
      setSelectedChecksum(null);
    }
  }

  function refineSelected() {
    if (selectedSvg == null) return;
    refineMutation.mutate(
      { markSvg: selectedSvg },
      {
        onSuccess: (data: LogoResponse) => {
          const refined = data.candidates[0];
          if (!refined || selectedIndex == null) return;
          setRefinedByIndex((prev) => ({ ...prev, [selectedIndex]: refined }));
          setSelectedSvg(refined.svg);
          setSelectedChecksum(refined.checksum);
          // Re-derive the kit against the refined mark so the deterministic
          // exports (recolored/mono/inverse/favicon) match the new mark.
          kitMutation.mutate({ markSvg: refined.svg, nonce: refreshNonce });
        },
      },
    );
  }

  function regenerateKit() {
    const next = refreshNonce + 1;
    setRefreshNonce(next);
    kitMutation.mutate({
      ...(selectedSvg ? { markSvg: selectedSvg } : {}),
      nonce: next,
    });
  }

  // Aggregate logo state. When EVERY slot has settled to error with no
  // successes, the panel renders ONE friendly block (classified by the first
  // error) instead of a grid of error cards.
  const logoAggregate = computeLogoAggregate(count, statusByIndex);
  const aggregateError = pickAggregateError(errorsByIndex);

  const kitState = kitStateFor(
    kitMutation.data,
    kitMutation.isPending,
    kitMutation.error,
  );

  // The grid is keyed by (name | style | count | regenNonce) so any of those
  // changing cleanly remounts every ConceptSlot (re-fires all in parallel).
  const genKey = `${name}|${style}|${count}|${regenNonce}`;

  // Defensive normalization of the carried TLD: trim + lowercase + strip a
  // leading dot. The page already does this, but BrandPanel is also reachable
  // from other surfaces (and via URL tampering), so we re-normalize here. An
  // empty value means "no pinned ending" — the header falls back to the bare
  // name and the availability strip scans just the default endings.
  const carriedTld = (tld ?? "").trim().toLowerCase().replace(/^\./, "");

  return (
    <section
      className="brand-panel brand-panel--page"
      aria-labelledby="brand-panel-title"
    >
      <header className="brand-head">
        <div>
          <p className="panel-kicker">
            {carriedTld ? "Branding" : "Brand identity for"}
          </p>
          <h2 id="brand-panel-title">
            {name}
            {carriedTld && (
              <span className="brand-head-tld">.{carriedTld}</span>
            )}
          </h2>
        </div>
      </header>

      <StepIndicator step={kitState === "success" ? 2 : 1} kitReady={kitState === "success"} />

      <div className="brand-body">
        <AvailabilityStrip name={name} tld={carriedTld} />
        <KitStep
          name={name}
          state={kitState}
          data={kitMutation.data}
          markSvg={selectedSvg ?? undefined}
          isPending={kitMutation.isPending}
          error={kitMutation.error}
          refreshNonce={refreshNonce}
          onRegenerate={regenerateKit}
          onRetry={() =>
            kitMutation.mutate({
              ...(selectedSvg ? { markSvg: selectedSvg } : {}),
              nonce: refreshNonce,
            })
          }
          logoStep={
            <LogoStep
              genKey={genKey}
              name={name}
              idea={idea}
              style={style}
              count={count}
              panelRegenNonce={regenNonce}
              slotRegenNonce={slotRegenNonce}
              aggregate={logoAggregate}
              aggregateError={aggregateError}
              statusByIndex={statusByIndex}
              refinedByIndex={refinedByIndex}
              refineIsPending={refineMutation.isPending}
              refineError={refineMutation.error}
              selectedChecksum={selectedChecksum}
              selectedIndex={selectedIndex}
              onStyleChange={setStyle}
              onCountChange={setCount}
              onSlotStatus={handleSlotStatus}
              onSelect={selectCandidate}
              onRegenerateSlot={regenerateSlot}
              onRefine={refineSelected}
              onTryAllAgain={() => setRegenNonce((n) => n + 1)}
            />
          }
        />
      </div>
    </section>
  );
}

/*
 * SAFE-RENDER AUDIT (binding — keep this comment accurate or update it).
 *
 * Every SVG that originates from the model (Recraft candidates, refined marks)
 * OR from the LLM-derived deterministic exports (recoloredMark / mono / inverse
 * / favicon) is rendered through `<img src={svgToDataUrl(svg)} alt=... />`. The
 * data URL is decoded by the browser's IMAGE pipeline, not the DOM parser, so:
 *
 *   - <script> tags inside the SVG cannot execute.
 *   - on* event-handler attributes cannot fire.
 *   - foreignObject / embedded HTML cannot reach the DOM.
 *
 * PHASE 2 surfaces that render SVG follow the SAME rule: the mockups block
 * (<MockupsBlock />) renders the recoloredMark / mark / inverse via
 * `svgToDataUrl(...)` <img> tags ONLY — never as inline markup. The ZIP
 * builder (TokensExports.downloadZip) reads SVG strings into a Blob via jszip
 * without ever injecting them into the DOM.
 *
 * There is NO `dangerouslySetInnerHTML` anywhere in the panel or its
 * sub-components. There is no `innerHTML` assignment. The only DOM writes are
 * the ephemeral <a> element created inside `downloadText` + `downloadZip`
 * (both carry NO SVG and are removed immediately after the synthetic click)
 * and the Google-Fonts <link> elements created inside <TypographyBlock />
 * (stylesheet links, not SVG).
 */
