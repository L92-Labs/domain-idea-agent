/**
 * Shared types for the /api/suggest pipeline (T1 refactor, formerly inline in
 * routes/suggest.ts). The pipeline is transport-agnostic: `run.ts` yields
 * SuggestEvents (see events.ts); the JSON route folds them into the exact
 * SuggestResponse shape, the /stream route serializes them as NDJSON.
 */
import type {
  SearchMode,
  NameSignals,
  TldOption,
  WebSearch,
} from "@domain-idea-agent/schemas";
import type { NameResearch } from "../enrich/index.ts";
import type { AvailabilityProvider } from "../availability/provider.ts";

/**
 * Internal row built during a round. Mirrors the route-local shape used in M1
 * plus the M2 advisory fields. Carries everything the post-round builder needs
 * to assemble a typed NameResult (including verdict inputs that are derived
 * AFTER history enrichment, so we defer the verdict call to the build phase).
 */
export interface ScoredRow {
  name: string;
  score: number;
  scoreBreakdown: Record<string, number>;
  crowding: ReturnType<typeof import("../scoring.ts").deriveCrowding>;
  tlds: TldOption[];
  research: NameResearch | null;
  signals: NameSignals;
  crossLanguageCollision?: "none" | "possible" | "likely";
  rationale?: string;
  hasFree: boolean;
  // Set during the wider-web screen. `true` only when a Brave search + AI
  // review actually ran for this row; an unscreened row stays `false` so the
  // verdict logic can distinguish "screened and clear" from "not screened".
  webScreened: boolean;
}

/** Aggregated result of one professional round. */
export interface RoundOutcome {
  /** All scored rows that survived the hard (toxic-substring) filter. */
  rows: ScoredRow[];
  /** Subset of `rows` that passed domain+crowding AND (web-screen OR no screen needed). */
  cleared: ScoredRow[];
  /** Rows that passed domain+crowding but failed (or were skipped by) the web screen. */
  webRejected: ScoredRow[];
  /** Cleared names' Brave+AI web verdict, keyed by name (used by both `results` and `webRejected` shaping). */
  webMap: Map<string, WebSearch>;
  /** Rejected names with one-line reasons, for round-2 negatives + findMore. */
  rejectedWithReasons: { name: string; reason: string }[];
  braveCalls: number;
  aiReviews: number;
  availChecks: number;
}

/**
 * The slice of the Workers Env the pipeline reads. Kept narrow so unit tests
 * can stub it without constructing a full Env (and so the pipeline never
 * touches secrets it does not need).
 */
export interface PipelineEnv {
  CACHE: KVNamespace;
  AI: Ai;
  BRAVE_API_KEY?: string;
  GITHUB_TOKEN?: string;
  /** Issue #6 — optional Docker Hub creds (docker namespace retry on 429). */
  DOCKERHUB_USERNAME?: string;
  DOCKERHUB_PAT?: string;
  NAMEGEN_MODEL?: string;
  WEB_ANALYSIS_MODEL?: string;
  AI_GATEWAY_ID?: string;
}

/** Validated, normalized request input (post route-level normalization). */
export interface PipelineInput {
  idea: string;
  /** Lowercased, deduped TLD set (route-normalized). */
  tlds: string[];
  mode: SearchMode;
  count?: number | undefined;
  maxLength?: number | undefined;
  allowHyphens?: boolean | undefined;
  language?: string | undefined;
  endingsPerName?: number | undefined;
  /** Issue #7 — advisory creative-direction hint for name-gen (optional). */
  direction?: string | undefined;
}

/** Provider + identity seams the pipeline needs from the route. */
export interface PipelineDeps {
  env: PipelineEnv;
  provider: AvailabilityProvider;
}
