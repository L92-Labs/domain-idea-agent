"use client";

import { RefreshCw } from "lucide-react";
import { type LogoCandidate, type LogoStyle } from "@/lib/api";
import { classifyError } from "@/lib/classify-error";
import { ConceptSlot } from "./concept-slot";
import { StyleCountControls } from "./style-count-controls";
import { ErrorCard, ForbiddenCard } from "./state-cards";
import type { ConceptCount, LogoAggregate, SlotStatus } from "./types";

/**
 * STEP 1 — Logo candidate grid (progressive). Renders the style/count controls
 * plus N ConceptSlots. Each slot fires its OWN mutation on mount so cards
 * resolve independently (skeleton -> svg -> error+inline-retry) as each
 * parallel request settles.
 *
 * Terminal failure: when EVERY concept fails, the grid is replaced with ONE
 * friendly block (classified by the first error) with a "Try again" that
 * re-fires the whole grid via `onTryAllAgain`.
 */
export function LogoStep(props: {
  genKey: string;
  name: string;
  idea: string;
  style: LogoStyle;
  count: ConceptCount;
  /** Panel-level nonce threaded into each slot's query key so the panel-wide
   * "Try all again" / "Regenerate marks" actions force a fresh fetch across the
   * grid (the per-(style,index) cache otherwise hits and skips the refetch). */
  panelRegenNonce: number;
  slotRegenNonce: Record<number, number>;
  aggregate: LogoAggregate;
  aggregateError: unknown;
  statusByIndex: Record<number, SlotStatus>;
  refinedByIndex: Record<number, LogoCandidate>;
  refineIsPending: boolean;
  refineError: unknown;
  selectedChecksum: string | null;
  selectedIndex: number | null;
  onStyleChange: (s: LogoStyle) => void;
  onCountChange: (c: ConceptCount) => void;
  onSlotStatus: (index: number, status: SlotStatus, error: unknown) => void;
  onSelect: (index: number, candidate: LogoCandidate) => void;
  onRegenerateSlot: (index: number) => void;
  onRefine: () => void;
  onTryAllAgain: () => void;
}) {
  const { aggregate, aggregateError, onTryAllAgain } = props;

  // Terminal failure: every concept failed. Show ONE friendly block (classified
  // by the first error) with a "Try again" that re-fires the whole grid.
  if (aggregate.kind === "all-failed") {
    const cls = classifyError(aggregateError);
    if (cls.kind === "forbidden") {
      return (
        <section className="brand-section logo-section" aria-labelledby="logo-step-title">
          <h3 id="logo-step-title" className="brand-section-title sr-only">
            Visual mark options
          </h3>
          <StyleCountControls
            style={props.style}
            count={props.count}
            onStyleChange={props.onStyleChange}
            onCountChange={props.onCountChange}
          />
          <ForbiddenCard
            title="Logo generation needs a Pro account"
            error={aggregateError}
            onRetry={onTryAllAgain}
          />
        </section>
      );
    }
    return (
      <section className="brand-section logo-section" aria-labelledby="logo-step-title">
        <StyleCountControls
          style={props.style}
          count={props.count}
          onStyleChange={props.onStyleChange}
          onCountChange={props.onCountChange}
        />
        <h3 id="logo-step-title" className="brand-section-title sr-only">
          Logo candidates
        </h3>
        <ErrorCard
          kind={cls.kind === "rate-limit" ? "rate-limit" : "provider"}
          error={aggregateError}
          onRetry={onTryAllAgain}
          context="logo"
        />
      </section>
    );
  }

  return (
    <section className="brand-section logo-section" aria-labelledby="logo-step-title">
      <div className="brand-section-head">
        <div>
          <p className="panel-kicker">02 · The visual mark</p>
          <h3 id="logo-step-title" className="brand-section-title">
            Give the direction a symbol
          </h3>
          <p className="brand-section-sub">
            {props.count} distinct directions, generated progressively. Optional — your strategy and brand guide work without one.
          </p>
        </div>
        <button
          className="text-button"
          type="button"
          onClick={onTryAllAgain}
          title="Re-roll every direction"
        >
          <RefreshCw size={14} aria-hidden="true" />
          Regenerate all
        </button>
      </div>

      <StyleCountControls
        style={props.style}
        count={props.count}
        onStyleChange={props.onStyleChange}
        onCountChange={props.onCountChange}
      />

      <p className="sr-only" role="status" aria-live="polite">
        Generating {props.count} logo candidates in parallel. Each appears as
        soon as it is ready.
      </p>

      {/*
        The grid is keyed by genKey (name|style|count|regenNonce) so any control
        change cleanly remounts every ConceptSlot, re-firing all in parallel.
      */}
      <LogoGrid
        key={props.genKey}
        name={props.name}
        idea={props.idea}
        style={props.style}
        count={props.count}
        panelRegenNonce={props.panelRegenNonce}
        slotRegenNonce={props.slotRegenNonce}
        refinedByIndex={props.refinedByIndex}
        refineIsPending={props.refineIsPending}
        selectedChecksum={props.selectedChecksum}
        selectedIndex={props.selectedIndex}
        onSlotStatus={props.onSlotStatus}
        onSelect={props.onSelect}
        onRegenerateSlot={props.onRegenerateSlot}
        onRefine={props.onRefine}
      />
    </section>
  );
}

function LogoGrid({
  name,
  idea,
  style,
  count,
  panelRegenNonce,
  slotRegenNonce,
  refinedByIndex,
  refineIsPending,
  selectedChecksum,
  selectedIndex,
  onSlotStatus,
  onSelect,
  onRegenerateSlot,
  onRefine,
}: {
  name: string;
  idea: string;
  style: LogoStyle;
  count: ConceptCount;
  panelRegenNonce: number;
  slotRegenNonce: Record<number, number>;
  refinedByIndex: Record<number, LogoCandidate>;
  refineIsPending: boolean;
  selectedChecksum: string | null;
  selectedIndex: number | null;
  onSlotStatus: (index: number, status: SlotStatus, error: unknown) => void;
  onSelect: (index: number, candidate: LogoCandidate) => void;
  onRegenerateSlot: (index: number) => void;
  onRefine: () => void;
}) {
  return (
    <ul className="brand-candidates" aria-label="Logo candidates">
      {Array.from({ length: count }, (_, i) => (
        <li key={i}>
          <ConceptSlot
            index={i}
            name={name}
            idea={idea}
            style={style}
            panelRegenNonce={panelRegenNonce}
            regenNonce={slotRegenNonce[i] ?? 0}
            refinedCandidate={refinedByIndex[i]}
            refineIsPending={refineIsPending && selectedIndex === i}
            selected={selectedIndex === i}
            selectedChecksum={selectedChecksum}
            onSlotStatus={onSlotStatus}
            onSelect={onSelect}
            onRegenerate={() => onRegenerateSlot(i)}
            onRefine={onRefine}
          />
        </li>
      ))}
    </ul>
  );
}
