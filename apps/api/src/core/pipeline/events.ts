/**
 * Event contract for the suggest pipeline (P2). `run.ts` yields these; two
 * transports consume them:
 *   - POST /api/suggest        → `foldSuggestEvents` rebuilds the exact
 *                                SuggestResponse JSON (back-compat, MCP).
 *   - POST /api/suggest/stream → NDJSON lines, one event per line, flushed as
 *                                each stage lands (progressive web render).
 */
import type {
  NameResult,
  SearchMode,
  SuggestResponse,
} from "@domain-idea-agent/schemas";

export type SuggestStage =
  | "generating"
  | "checking"
  | "researching"
  | "screening"
  | "shaping";

export type SuggestEvent =
  | {
      type: "meta";
      searchId: string;
      mode: SearchMode;
      requestedTlds: string[];
      checkedTlds: string[];
      requestedTldCount: number;
      checkedTldCount: number;
      capHit: boolean;
    }
  | { type: "status"; stage: SuggestStage; round: number }
  /**
   * Provisional rows, upsert-by-name. `checked` lands right after availability
   * (score + per-TLD availability, crowding still "unknown"); `enriched`
   * patches the same rows once per-name research resolves. These are NOT the
   * authoritative shortlist — the final `results` event is.
   */
  | { type: "rows"; stage: "checked" | "enriched"; rows: NameResult[] }
  /** Authoritative, fully-shaped shortlist (verdicts, history, ordering). */
  | { type: "results"; results: NameResult[] }
  /** Professional mode only: rows excluded by the wider-web screen. */
  | { type: "rejected"; rows: NameResult[] }
  | {
      type: "summary";
      professionalSummary?: string;
      budget?: SuggestResponse["budget"];
      findMore?: SuggestResponse["findMore"];
    }
  | { type: "done"; outcome: "success" | "empty" }
  | { type: "error"; code: string; message: string; status: number };

/** Thrown by `foldSuggestEvents` when the pipeline emitted an error event. */
export class PipelineError extends Error {
  readonly code: string;
  readonly status: number;
  constructor(code: string, message: string, status: number) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

/**
 * Fold a completed event stream into the exact SuggestResponse shape the JSON
 * route has always returned (back-compat: schema snapshots + 589 tests assert
 * it). Events may arrive in any order; later `results` events win.
 */
export function foldSuggestEvents(events: SuggestEvent[]): SuggestResponse {
  let searchId = "";
  let mode: SearchMode | undefined;
  let meta: Extract<SuggestEvent, { type: "meta" }> | null = null;
  const results: NameResult[] = [];
  const rejected: NameResult[] = [];
  let summary: Extract<SuggestEvent, { type: "summary" }> | null = null;

  for (const event of events) {
    switch (event.type) {
      case "meta":
        meta = event;
        searchId = event.searchId;
        mode = event.mode;
        break;
      case "results":
        results.length = 0;
        results.push(...event.results);
        break;
      case "rejected":
        rejected.length = 0;
        rejected.push(...event.rows);
        break;
      case "summary":
        summary = event;
        break;
      case "error":
        throw new PipelineError(event.code, event.message, event.status);
      default:
        break;
    }
  }

  if (!meta) {
    throw new PipelineError(
      "PIPELINE_INCOMPLETE",
      "pipeline ended before meta",
      502,
    );
  }

  const pro = mode === "professional";
  return {
    results,
    ...(pro ? { webRejected: rejected } : {}),
    requestedTlds: meta.requestedTlds,
    checkedTlds: meta.checkedTlds,
    requestedTldCount: meta.requestedTldCount,
    checkedTldCount: meta.checkedTldCount,
    capHit: meta.capHit,
    searchId,
    mode,
    ...(summary?.professionalSummary ? { professionalSummary: summary.professionalSummary } : {}),
    ...(pro && summary?.budget ? { budget: summary.budget } : {}),
    ...(summary?.findMore ? { findMore: summary.findMore } : {}),
  };
}

/** Serialize one event as an NDJSON line (no trailing newline). */
export function encodeNdjsonLine(event: SuggestEvent): string {
  return JSON.stringify(event);
}
