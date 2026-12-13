"use client";

import { useEffect, useRef, useState, type ComponentType } from "react";
import {
  AlertCircle,
  AlertTriangle,
  Clock,
  Compass,
  Lock,
  ServerCrash,
  WifiOff,
  type LucideProps,
} from "lucide-react";
import type { NameResult, SuggestResponse } from "@domain-idea-agent/schemas";
import { classifyError, type ClassifiedError } from "@/lib/classify-error";
import type { SuggestStage } from "@/lib/api";
import { Results } from "./results";
import { CapTruthReport } from "./cap-truth";
import { FindMore } from "./find-more";

/**
 * M2.10 — full result-area state machine.
 *
 * One component owns the mapping (mutation state) → (announced UI region), so
 * each terminal state renders with the correct ARIA live politeness:
 *
 *   idle                       nothing rendered (no live announcement)
 *   loading                    aria-busy + role=status (polite)
 *   partial (professionalSummary) role=status, honest strongest-shortlist msg
 *   success (results ≥ 1)      role=region (announced via the parent live region)
 *   zero-result                role=status, “try another angle” + revise CTA
 *   error 4xx (validation)     role=alert, manual retry only
 *   error 429 (rate-limit)     role=alert, retry-after copy, auto-retry w/ backoff
 *   error 5xx (provider)       role=alert, provider-outage copy, auto-retry
 *   error other                role=alert, generic manual-retry
 *
 * Auto-retry is opt-in for 429/5xx only (transient) and runs ≤3 attempts with
 * exponential backoff (1s, 2s, 4s). Validation 4xx never auto-retries — the
 * brief itself is the problem. The manual CTA is always present so the user
 * can retry on their own terms.
 *
 * The shared classifier in `@/lib/classify-error` covers the `forbidden` kind
 * too (used by the brand panel's /api/logo surface); this state machine simply
 * never expects a 401/403 from /api/suggest, so the `forbidden` arm in
 * ERROR_COPY below is the same generic copy as `unknown` for safety.
 */

const MAX_AUTO_RETRIES = 3;

export interface IterationHandlers {
  instruction: string;
  canSearch: boolean;
  onShorter: () => void;
  onBrandable: () => void;
  onRetry: () => void;
}

export function ResultsState({
  isPending,
  data,
  error,
  count,
  turnstileReady,
  iterationProps,
  idea,
  stage,
  provisional,
  onRetry,
  onAutoRetry,
  onFindMore,
  onMoreLikeThis,
  onOpenAccess,
}: {
  isPending: boolean;
  data: SuggestResponse | undefined;
  error: unknown;
  count: number;
  turnstileReady: boolean;
  iterationProps: IterationHandlers;
  /** Bare search idea — threaded into the /brand deep link as ?idea=. */
  idea?: string;
  /** P2 — live server pipeline stage (drives the loading checklist). */
  stage?: SuggestStage | null;
  /** P2 — provisional rows streamed before the validated final response. */
  provisional?: NameResult[];
  onRetry: () => void;
  /** Called with the same idea that just failed. Used for auto-retry. */
  onAutoRetry: () => void;
  onFindMore: () => void;
  /** M2.9 — per-result "more like this" handler. */
  onMoreLikeThis?: (name: string) => void;
  /** P5 — open the email-verification dialog (rate-limit upsell). */
  onOpenAccess?: () => void;
}) {
  // ---- Loading ----------------------------------------------------------
  if (isPending) {
    return (
      <LoadingState
        count={count}
        stage={stage ?? null}
        provisional={provisional ?? []}
        idea={idea}
      />
    );
  }

  // ---- Error states -----------------------------------------------------
  if (error) {
    return (
      <ErrorState
        classified={classifyError(error)}
        onRetry={onRetry}
        onAutoRetry={onAutoRetry}
        canRetry={turnstileReady}
        onOpenAccess={onOpenAccess}
      />
    );
  }

  // ---- Success / partial / zero-result ---------------------------------
  if (!data) return null;

  const hasResults = data.results.length > 0;
  const hasWebRejected = (data.webRejected?.length ?? 0) > 0;
  const partial = Boolean(data.professionalSummary);
  const findMore = data.findMore;

  // Zero-result: no accepted results AND nothing rejected either.
  if (!hasResults && !hasWebRejected) {
    return <ZeroResultState />;
  }

  return (
    <>
      <CapTruthReport response={data} />
      {partial && data.professionalSummary && (
        <PartialState summary={data.professionalSummary} />
      )}
      {hasResults && (
        <>
          <Iteration {...iterationProps} />
          {findMore && (
            <FindMore
              instruction={findMore.instruction}
              avoid={findMore.avoid}
              canSearch={iterationProps.canSearch}
              onFindMore={onFindMore}
            />
          )}
        </>
      )}
      <Results
        results={data.results}
        webRejected={data.webRejected ?? []}
        idea={idea}
        onMoreLikeThis={
          onMoreLikeThis
            ? (result) => onMoreLikeThis(result.name)
            : undefined
        }
      />
    </>
  );
}

/**
 * P2 — map the live server stage to a checklist index. `null` (no stream
 * events, e.g. the non-streaming fallback path) keeps the legacy timer-driven
 * phases.
 */
const STAGE_PHASE: Record<SuggestStage, number> = {
  generating: 0,
  checking: 1,
  researching: 2,
  screening: 2,
  shaping: 3,
};

function LoadingState({
  count,
  stage,
  provisional,
  idea,
}: {
  count: number;
  stage: SuggestStage | null;
  provisional: NameResult[];
  idea?: string;
}) {
  // Timer-driven phases remain the fallback when the server does not stream
  // stage events; otherwise the checklist is driven by REAL pipeline progress.
  const [timedPhase, setTimedPhase] = useState(0);
  const streamPhase = stage ? STAGE_PHASE[stage] : null;

  useEffect(() => {
    if (streamPhase !== null) return; // real stages win — no timers
    const timers = LOADING_PHASES.slice(1).map((step, index) =>
      window.setTimeout(() => setTimedPhase(index + 1), step.at),
    );
    return () => timers.forEach((t) => window.clearTimeout(t));
  }, [streamPhase]);

  const phase = streamPhase ?? timedPhase;

  return (
    <section
      className="loading-state"
      role="status"
      aria-busy="true"
      aria-live="polite"
      aria-labelledby="loading-title"
    >
      <div className="loading-heading">
        <div>
          <p className="panel-kicker">Working through the brief</p>
          <h2 id="loading-title">Generating and checking {count} names</h2>
        </div>
        <span className="loading-status">
          <span className="loading-pulse" aria-hidden="true" />
          Live check in progress
        </span>
      </div>

      <ol className="loading-steps">
        {LOADING_PHASES.map((step, index) => (
          <li
            key={step.label}
            className="loading-step"
            data-state={index < phase ? "done" : index === phase ? "active" : "pending"}
          >
            <span className="loading-step-mark" aria-hidden="true" />
            {step.label}
            {index === phase && <span className="sr-only"> (in progress)</span>}
          </li>
        ))}
      </ol>

      {provisional.length > 0 ? (
        // Progressive rows: checked/enriched results stream in as they land.
        // They render exactly like final rows (same component) — the final
        // validated response replaces them when the request settles.
        <div className="provisional-results" data-live="true">
          <Results results={provisional} idea={idea} />
        </div>
      ) : (
        <div className="list skeleton-list" aria-hidden="true">
          {Array.from({ length: 5 }).map((_, index) => (
            <div className="item skeleton" data-row={index + 1} key={index}>
              <div className="item-main">
                <span className="sk-line sk-domain" />
                <span className="sk-line sk-meta" />
              </div>
              <span className="sk-line sk-score" />
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

const LOADING_PHASES = [
  { at: 0, label: "Generating name ideas with AI" },
  { at: 4500, label: "Checking live domain availability" },
  { at: 7000, label: "Researching name collisions" },
  { at: 9000, label: "Ranking your shortlist" },
] as const;

function ZeroResultState() {
  return (
    <section
      className="empty-state"
      role="status"
      aria-live="polite"
      aria-labelledby="empty-title"
    >
      <span className="state-icon state-icon-compass" aria-hidden="true">
        <Compass size={22} />
      </span>
      <div>
        <p className="panel-kicker">No shortlist yet</p>
        <h2 id="empty-title">This brief needs another angle.</h2>
        <p>
          Try a more specific audience, a different tone, a broader set of endings,
          or switch to Explore mode for a wider net.
        </p>
        <a href="#search-workspace">Revise the brief</a>
      </div>
    </section>
  );
}

function PartialState({ summary }: { summary: string }) {
  return (
    <section
      className="partial-state"
      role="status"
      aria-live="polite"
      aria-labelledby="partial-title"
    >
      <p className="panel-kicker">Strict filters engaged</p>
      <h2 id="partial-title">Returning the strongest shortlist we could verify</h2>
      <p>{summary}</p>
    </section>
  );
}

function ErrorState({
  classified,
  onRetry,
  onAutoRetry,
  canRetry,
  onOpenAccess,
}: {
  classified: ClassifiedError;
  onRetry: () => void;
  onAutoRetry: () => void;
  canRetry: boolean;
  onOpenAccess?: () => void;
  }) {
  // Auto-retry: transient (429/5xx/transport) only, ≤3 attempts, exponential
  // backoff (1s, 2s, 4s). Validation 4xx never auto-retries.
  const attemptRef = useRef(0);
  const [autoMsg, setAutoMsg] = useState<string | null>(null);
  const isTransient =
    classified.kind === "rate-limit" ||
    classified.kind === "provider" ||
    classified.kind === "transport";

  useEffect(() => {
    if (!isTransient) {
      setAutoMsg(null);
      return;
    }
    if (!canRetry) {
      setAutoMsg(null);
      return;
    }
    if (attemptRef.current >= MAX_AUTO_RETRIES) {
      setAutoMsg(null);
      return;
    }
    const attempt = attemptRef.current;
    const delay = 1000 * 2 ** attempt; // 1s, 2s, 4s
    setAutoMsg(
      `Retrying in ${Math.round(delay / 1000)} second${delay >= 2000 ? "s" : ""} (attempt ${attempt + 1} of ${MAX_AUTO_RETRIES})…`,
    );
    const id = window.setTimeout(() => {
      attemptRef.current += 1;
      onAutoRetry();
    }, delay);
    return () => window.clearTimeout(id);
  }, [classified, isTransient, canRetry, onAutoRetry]);

  const copy = ERROR_COPY[classified.kind];
  const Icon = copy.icon;
  const showAutoRetry = isTransient && canRetry && attemptRef.current < MAX_AUTO_RETRIES;

  return (
    <section
      className={`error-state error-${classified.kind}`}
      role="alert"
      aria-live="assertive"
      aria-labelledby="error-title"
    >
      <div className="error-head">
        <span className="state-icon state-icon-danger" aria-hidden="true">
          <Icon size={22} />
        </span>
        <div>
          <p className="panel-kicker">{copy.kicker}</p>
          <h2 id="error-title">{copy.title}</h2>
        </div>
      </div>
      <p className="error-message">{classified.message}</p>
      {classified.kind === "rate-limit" && (
        <p className="error-hint">
          You've hit the per-IP request limit. Wait a moment before trying again,
          or refine the brief and run a single focused pass.
        </p>
      )}
      {classified.kind === "provider" && (
        <p className="error-hint">
          The availability or name-generation service is unreachable. We'll keep
          retrying automatically for a few seconds; you can also retry manually.
        </p>
      )}
      {classified.kind === "validation" && (
        <p className="error-hint">
          The brief couldn't be processed as written. Edit it and try again.
        </p>
      )}
      {showAutoRetry && autoMsg && (
        <p className="error-auto" role="status">
          {autoMsg}
        </p>
      )}
      <div className="error-actions">
        <button
          className="error-retry"
          type="button"
          onClick={() => {
            attemptRef.current = 0;
            onRetry();
          }}
          disabled={!canRetry}
        >
          Try again
        </button>
        <a className="error-revise" href="#search-workspace">
          Revise the brief
        </a>
      </div>
      {classified.kind === "rate-limit" && onOpenAccess && (
        <p className="error-upsell">
          Or{" "}
          <button className="text-button" type="button" onClick={onOpenAccess}>
            verify your email
          </button>{" "}
          for a much higher free quota (60 searches/hour, no account).
        </p>
      )}
    </section>
  );
}

const ERROR_COPY: Record<
  ClassifiedError["kind"],
  { kicker: string; title: string; icon: ComponentType<LucideProps> }
> = {
  "rate-limit": {
    kicker: "Rate limited",
    title: "Too many searches from this network",
    icon: Clock,
  },
  provider: {
    kicker: "Service disruption",
    title: "We couldn't reach the availability service",
    icon: ServerCrash,
  },
  transport: {
    kicker: "Network issue",
    title: "The request didn't reach the server",
    icon: WifiOff,
  },
  validation: {
    kicker: "Couldn't process",
    title: "This brief couldn't be turned into names",
    icon: AlertTriangle,
  },
  // The search surface never expects a 401/403 from /api/suggest; the brand
  // panel is the only consumer of the `forbidden` bucket. Falls back to the
  // generic "something went wrong" copy for safety.
  forbidden: {
    kicker: "Something went wrong",
    title: "We couldn't build this shortlist",
    icon: Lock,
  },
  unknown: {
    kicker: "Something went wrong",
    title: "We couldn't build this shortlist",
    icon: AlertCircle,
  },
};

function Iteration({
  instruction,
  canSearch,
  onShorter,
  onBrandable,
  onRetry,
}: IterationHandlers) {
  return (
    <section className="iterate" aria-labelledby="refine-title">
      <div>
        <p className="panel-kicker">Keep exploring</p>
        <h2 id="refine-title">Refine this direction</h2>
      </div>
      <div className="iterate-actions">
        <button
          className="iter"
          type="button"
          onClick={onShorter}
          disabled={!canSearch || instruction === "make names shorter"}
        >
          Make them shorter
        </button>
        <button
          className="iter"
          type="button"
          onClick={onBrandable}
          disabled={
            !canSearch || instruction === "make names more brandable, coined and memorable"
          }
        >
          More ownable
        </button>
        <button
          className="iter"
          type="button"
          onClick={onRetry}
          disabled={!canSearch || instruction === ""}
        >
          Reset direction
        </button>
      </div>
      {instruction && <p className="iter-active">Current direction: {instruction}</p>}
    </section>
  );
}
