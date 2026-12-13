"use client";

import { useEffect, useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { Check, RefreshCw, Wand2 } from "lucide-react";
import {
  generateLogo,
  type LogoCandidate,
  type LogoStyle,
} from "@/lib/api";
import { classifyError, isFreeBudgetExhausted, isFreeDailyLimit } from "@/lib/classify-error";

// Refinement uses the paid Recraft Pro model and stays behind a Pro API key,
// which the web studio never sends — so the button would always 403. Hidden
// until the tier rework opens refinement to verified free users.
const REFINE_AVAILABLE = false;
import { svgToDataUrl } from "@/lib/brand-helpers";
import type { SlotStatus } from "./types";

/**
 * One concept direction. Fires its OWN useQuery on mount, so the parent grid's
 * N slots resolve independently (progressive rendering). Each card shows
 * skeleton -> svg -> error+inline-retry as its single query settles.
 *
 * The `concept: index` request tells the server to generate ONLY this one
 * direction (exactly 1 candidate), so per-card spend is one image.
 *
 * CACHING (binding refactor): the query key encodes (name, idea, style, index,
 * panelRegenNonce, regenNonce). TanStack-query caches at the QueryClient level,
 * so the cache SURVIVES unmount/remount — switching styles and switching back
 * resolves the cached candidates instantly with NO new API call. In-flight
 * requests continue after unmount (TanStack v5 default), and `gcTime: Infinity`
 * keeps the resolved result for the whole session so switch-back never re-fires.
 * `panelRegenNonce` (the panel-level "Try all again" / "Regenerate marks")
 * and `regenNonce` (this slot's per-card Regenerate) are part of the key, so
 * those explicit re-roll actions change the key and force a fresh fetch.
 */
export function ConceptSlot({
  index,
  name,
  idea,
  style,
  panelRegenNonce,
  regenNonce,
  refinedCandidate,
  refineIsPending,
  selected,
  selectedChecksum,
  onSlotStatus,
  onSelect,
  onRegenerate,
  onRefine,
}: {
  index: number;
  name: string;
  idea: string;
  style: LogoStyle;
  /** Panel-level nonce ("Try all again" / aggregate retry). Bumping it changes
   * the query key for EVERY slot, forcing a fresh fetch across the grid. */
  panelRegenNonce: number;
  /** Per-slot nonce (this card's Regenerate). Bumping it changes only this
   * slot's query key, forcing a fresh fetch for this card alone. */
  regenNonce: number;
  refinedCandidate?: LogoCandidate;
  refineIsPending: boolean;
  selected: boolean;
  selectedChecksum: string | null;
  onSlotStatus: (index: number, status: SlotStatus, error: unknown) => void;
  onSelect: (index: number, candidate: LogoCandidate) => void;
  onRegenerate: () => void;
  onRefine: () => void;
}) {
  const query = useQuery({
    queryKey: ["logo", name, idea ?? "", style, index, panelRegenNonce, regenNonce],
    // `concepts: 6` asks the server to build the full direction list so any
    // slot index (0..5) resolves; `concept: index` still selects exactly ONE
    // direction, so each request generates one image. Without it the server
    // defaults to 3 directions and slots 4-6 could never resolve.
    queryFn: () => generateLogo({ name, brief: idea, style, concepts: 6, concept: index }),
    // Logos are deterministic per (style,index,nonces) and never auto-refetch.
    // The only re-fire paths are the explicit Regenerate / Try-all-again
    // buttons, which change the query key. Infinity keeps the cache for the
    // whole session so switch-back shows resolved candidates instantly.
    staleTime: Infinity,
    gcTime: Infinity,
    retry: false,
    refetchOnWindowFocus: false,
    refetchOnMount: false,
    refetchOnReconnect: false,
  });

  const data = query.data;
  const isPending = query.isPending;
  const error = query.error;

  // Report this slot's status up so the panel can detect the all-failed state.
  useEffect(() => {
    if (isPending) onSlotStatus(index, "pending", undefined);
    else if (error) onSlotStatus(index, "error", error);
    else if (data && data.candidates.length > 0)
      onSlotStatus(index, "success", undefined);
  }, [isPending, error, data, index]);

  // The EFFECTIVE candidate: a refine override shadows the slot's own result so
  // the selected card displays the polished mark after the user clicks Refine.
  const ownCandidate = data?.candidates[0];
  const effective: LogoCandidate | undefined = refinedCandidate ?? ownCandidate;

  const status = effective
    ? "ready"
    : isPending
      ? "loading"
      : error
        ? classifyError(error).kind === "forbidden"
          ? "forbidden"
          : "error"
        : "idle";

  return (
    <ConceptCardView
      index={index}
      status={status}
      candidate={effective}
      ownConceptLabel={ownCandidate?.concept}
      error={error}
      selected={selected}
      selectedChecksum={selectedChecksum}
      refineIsPending={refineIsPending}
      onSelect={() => effective && onSelect(index, effective)}
      onRegenerate={onRegenerate}
      onRetry={() => {
        void query.refetch();
      }}
      onRefine={onRefine}
    />
  );
}

/**
 * Pure view for a concept card. Split from ConceptSlot so the rendering branches
 * (skeleton / ready / error / forbidden) stay readable and independently
 * testable. The SVG is ALWAYS rendered via a sandboxed data-URL <img> — never
 * dangerouslySetInnerHTML (see the brand-panel file-header audit).
 */
function ConceptCardView({
  index,
  status,
  candidate,
  ownConceptLabel,
  error,
  selected,
  selectedChecksum,
  refineIsPending,
  onSelect,
  onRegenerate,
  onRetry,
  onRefine,
}: {
  index: number;
  status: "idle" | "loading" | "ready" | "error" | "forbidden";
  candidate?: LogoCandidate;
  ownConceptLabel?: string;
  error: unknown;
  selected: boolean;
  selectedChecksum: string | null;
  refineIsPending: boolean;
  onSelect: () => void;
  onRegenerate: () => void;
  onRetry: () => void;
  onRefine: () => void;
}) {
  const dataUrl = useMemo(
    () => (candidate ? svgToDataUrl(candidate.svg) : null),
    [candidate],
  );
  const isSelected =
    selected || (candidate != null && selectedChecksum === candidate.checksum);
  // Effective label for display: a refined mark reports "Refined"; otherwise the
  // concept direction label from the underlying candidate.
  const conceptLabel = candidate?.concept ?? ownConceptLabel;
  const alt = conceptLabel
    ? `Logo candidate ${index + 1} — ${conceptLabel}`
    : `Logo candidate ${index + 1}`;

  // Loading skeleton. aria-live polite announces "generating" -> "ready".
  if (status === "loading" || status === "idle") {
    return (
      <article
        className="brand-candidate brand-candidate--loading"
        aria-label={`Candidate ${index + 1}`}
        aria-busy="true"
      >
        <p className="sr-only" role="status" aria-live="polite">
          Generating candidate {index + 1}.
        </p>
        <div className="brand-candidate-canvas sk-shimmer" aria-hidden="true" />
        <div className="brand-candidate-foot">
          <span className="brand-candidate-placeholder" aria-hidden="true">
            Direction {index + 1}
          </span>
        </div>
      </article>
    );
  }

  // Per-card error (inline retry). This branch is reached only when at least one
  // sibling succeeded (otherwise the panel shows the aggregate friendly block).
  if (status === "error" || status === "forbidden") {
    const cls = classifyError(error);
    const headline = isFreeBudgetExhausted(error)
      ? "Free budget used up for today"
      : isFreeDailyLimit(error)
      ? "Free logo limit reached for today"
      : cls.kind === "forbidden"
        ? "Logos paused"
        : cls.kind === "rate-limit"
          ? "Slow down"
          : "This mark failed";
    return (
      <article
        className="brand-candidate brand-candidate--error"
        aria-label={`Candidate ${index + 1} failed`}
      >
        <p className="brand-candidate-error" role="alert" aria-live="assertive">
          {headline}. {cls.message}
        </p>
        <button className="ra-button" type="button" onClick={onRetry}>
          <RefreshCw size={14} aria-hidden="true" />
          Retry
        </button>
      </article>
    );
  }

  // Ready: render the candidate svg + concept label + select / regenerate, and
  // (when selected) the opt-in Refine action.
  return (
    <article
      className="brand-candidate"
      data-selected={isSelected}
      aria-label={`Candidate ${index + 1}`}
    >
      <div className="brand-candidate-canvas">
        {dataUrl && (
          <img
            src={dataUrl}
            alt={alt}
            className="brand-candidate-img"
            // decoding=async lets the browser paint the rest first.
            decoding="async"
            // No scripts can run from a data:image/svg+xml <img>; the sandbox
            // is the browser's image-decode pipeline, not the DOM parser.
          />
        )}
      </div>
      <p className="brand-candidate-caption">
        <span>{conceptLabel ?? `Direction ${index + 1}`}</span>
        <span>Editable SVG</span>
      </p>
      <p className="sr-only" role="status" aria-live="polite">
        Candidate {index + 1}
        {conceptLabel ? ` — ${conceptLabel}` : ""} ready.
      </p>
      <div className="brand-candidate-actions">
        <button
          className="ra-button"
          type="button"
          onClick={onSelect}
          aria-pressed={isSelected}
          aria-label={
            isSelected
              ? `Selected candidate ${index + 1}`
              : `Select candidate ${index + 1}`
          }
        >
          <Check size={14} aria-hidden="true" />
          {isSelected ? "Selected" : "Select this mark"}
        </button>
        {REFINE_AVAILABLE && isSelected && (
          <button
            className="text-button"
            type="button"
            onClick={onRefine}
            disabled={refineIsPending}
            title="Polish this mark with the Pro model (refinement only)"
          >
            <Wand2 size={14} aria-hidden="true" />
            {refineIsPending ? "Refining…" : "Refine mark"}
          </button>
        )}
        <button
          className="text-button"
          type="button"
          onClick={onRegenerate}
          aria-label={`Regenerate candidate ${index + 1}`}
          title="Re-roll just this direction"
        >
          <RefreshCw size={14} aria-hidden="true" />
          Regenerate
        </button>
      </div>
    </article>
  );
}
