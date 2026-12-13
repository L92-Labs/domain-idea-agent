/**
 * M2.3 — deterministic advisory verdict + reason strings.
 *
 * Pure functions of EXISTING signals already on (or reachable from) a
 * NameResult row. No new model calls, no network. The verdict is ADVISORY
 * ONLY (binding, M2.3): it MUST NOT change the published base score. The
 * 35/25/20/10/10 split stays pure; verdict is a derived badge.
 *
 * Verdict ladder:
 *   strong-candidate — every audited signal is green.
 *   usable           — at least one minor concern; no material concern.
 *   needs-caution    — at least one material concern.
 *
 * "unknown" signals NEVER push a name toward needs-caution (absence of evidence
 * is not evidence of risk). They DO prevent strong-candidate, because we cannot
 * honestly call something ready-to-register when required probes did not run.
 *
 * Each verdict ships with `verdictReasons`: a deterministic, deduped, plain-
 * English string array (≤6 items). The web UI renders these next to the verdict
 * badge; M4 API reference + MCP tool docs reproduce them verbatim. Keep the
 * strings stable — tests assert exact text.
 */
import type {
  Crowding,
  Enrichment,
  NameSignals,
  Verdict,
  WebFootprintAnalysis,
  WebSearch,
} from "@domain-idea-agent/schemas";

export interface VerdictInput {
  name: string;
  /** Has at least one free TLD on the row (already computed by the route). */
  hasFreeTld: boolean;
  crowding: Crowding;
  /** Namespaces + history + liability + collision. Null when not researched. */
  enrichment: Enrichment | null | undefined;
  /** Wider-web review (Brave + AI). Absent when not run (Explore / budget). */
  web: WebSearch | undefined;
  /** Advisory deterministic signals (radio/typo). */
  signals: NameSignals | undefined;
  /** Cross-language collision flag from the name-gen LLM call. */
  crossLanguageCollision: "none" | "possible" | "likely" | undefined;
  /**
   * Whether the wider-web (Brave+AI) screen actually RAN for this row. A row
   * can carry a heuristic `web` from /api/deepcheck that did not flow through
   * the professional screen; the verdict must distinguish "screened and clear"
   * (strong-candidate eligible) from "not screened" (usability unknown).
   */
  webScreened: boolean;
}

export interface VerdictOutput {
  verdict: Verdict;
  reasons: string[];
}

/** Reason text — keep stable; tests assert exact strings. */
const REASON = {
  noFreeTld: "No free TLD in the requested set.",
  crowdingHigh: "Name is already contested across builder namespaces.",
  crowdingMedium: "Some builder-namespace overlap is present.",
  crowdingUnknown: "Crowding could not be measured; review manually.",
  liabilityPriorUse: "Domain shows signs of prior use (Wayback, certs, or DNS).",
  liabilityUnknown: "History probes were incomplete; treat as unknown.",
  webStrong: "Multiple established sites already use this exact name.",
  webModerate: "At least one established site uses this exact name.",
  webUnscreened: "Wider-web screen did not run; overlap unknown.",
  signalsRadioHigh: "Name is hard to spell out loud (radio-test ambiguity).",
  signalsTypoHigh: "Name contains a likely typo/stutter pattern.",
  crossLangLikely: "Name reads as an unfortunate word in another language.",
  crossLangPossible: "Name may read awkwardly in another language.",
  namespacesTaken: "Same handle is already taken on a builder registry.",
} as const;

/**
 * Compute the advisory verdict + reasons for one row. Pure & deterministic.
 *
 * The verdict is the WORST rung touched by any signal:
 *   needs-caution ⊃ { high crowding, prior_use, strong/moderate web, high
 *                     radio/typo, likely cross-lang }
 *   usable        ⊃ { medium crowding, low radio/typo, possible cross-lang,
 *                     no free TLD, unscreened web }
 *   strong-candidate — none of the above AND every required probe ran.
 */
export function deriveVerdict(input: VerdictInput): VerdictOutput {
  const reasons: string[] = [];
  // 0 = strong, 1 = usable, 2 = caution. max() over every signal so the worst
  // concern wins. Using a number (not a closure-mutated string) keeps TS's
  // control-flow narrowing honest and avoids a class of "comparison has no
  // overlap" false positives.
  let severity = 0;
  const bumpUsable = () => {
    severity = Math.max(severity, 1);
  };
  const bumpCaution = () => {
    severity = Math.max(severity, 2);
  };

  // Availability — required for a strong verdict.
  if (!input.hasFreeTld) {
    reasons.push(REASON.noFreeTld);
    bumpUsable();
  }

  // Crowding — never penalize "unknown"; just withhold strong-candidate.
  if (input.crowding === "high") {
    reasons.push(REASON.crowdingHigh);
    bumpCaution();
  } else if (input.crowding === "medium") {
    reasons.push(REASON.crowdingMedium);
    bumpUsable();
  } else if (input.crowding === "unknown") {
    reasons.push(REASON.crowdingUnknown);
    bumpUsable();
  }

  // Liability + namespace takes from enrichment.
  const enr = input.enrichment;
  if (enr) {
    if (enr.liability === "prior_use") {
      reasons.push(REASON.liabilityPriorUse);
      bumpCaution();
    } else if (enr.liability === "unknown") {
      reasons.push(REASON.liabilityUnknown);
      bumpUsable();
    }
    const takenSources = Object.entries(enr.namespaces)
      .filter(([, v]) => v === "taken")
      .map(([k]) => k);
    if (takenSources.length > 0 && input.crowding !== "high" && input.crowding !== "medium") {
      // Avoid double-counting with the crowding badge: only surface this when
      // crowding did not already flag the same overlap.
      reasons.push(REASON.namespacesTaken);
      bumpUsable();
    }
  }

  // Wider-web footprint. screen=true is required for a strong verdict: an
  // unscreened row is "usable" at best because we cannot honestly claim clear.
  if (input.webScreened) {
    const level = input.web?.analysis?.level;
    if (level === "strong") {
      reasons.push(REASON.webStrong);
      bumpCaution();
    } else if (level === "moderate") {
      reasons.push(REASON.webModerate);
      bumpCaution();
    }
  } else {
    reasons.push(REASON.webUnscreened);
    bumpUsable();
  }

  // Advisory signals (radio / typo).
  if (input.signals) {
    if (input.signals.radioAmbiguity === "high") {
      reasons.push(REASON.signalsRadioHigh);
      bumpCaution();
    }
    if (input.signals.typoRisk === "high") {
      reasons.push(REASON.signalsTypoHigh);
      bumpCaution();
    }
    // T6 — well-known-brand proximity. "high" is a material concern (a name
    // one step from a famous mark invites a dispute); "low" is a review hint.
    const proximity = input.signals.tmProximity;
    if (proximity?.level === "high" && proximity.match) {
      reasons.push(
        `Name is very close to the well-known brand "${proximity.match}".`,
      );
      bumpCaution();
    } else if (proximity?.level === "low" && proximity.match) {
      reasons.push(`Name resembles the brand "${proximity.match}".`);
      bumpUsable();
    }
    // Low-level signals nudge to "usable" only — they are not blocking.
    if (
      input.signals.radioAmbiguity === "low" ||
      input.signals.typoRisk === "low"
    ) {
      bumpUsable();
    }
  }

  // Cross-language collision (LLM flag, advisory only).
  if (input.crossLanguageCollision === "likely") {
    reasons.push(REASON.crossLangLikely);
    bumpCaution();
  } else if (input.crossLanguageCollision === "possible") {
    reasons.push(REASON.crossLangPossible);
    bumpUsable();
  }

  const verdict: Verdict =
    severity >= 2 ? "needs-caution" : severity === 1 ? "usable" : "strong-candidate";

  return { verdict, reasons: dedupe(reasons).slice(0, 6) };
}

/**
 * M2.5 — "why this name survived" evidence. Short, plain-English strings
 * derived from the filters/signals the row PASSED (not the concerns that
 * remain — those are in verdictReasons). Free-signal only: never references
 * Brave/AI output verbatim and never includes PII. Helps the user understand
 * what was checked vs skipped.
 */
export function deriveSurvivalEvidence(input: VerdictInput): string[] {
  const out: string[] = [];
  if (input.hasFreeTld) {
    out.push("At least one requested TLD is available to register.");
  }
  if (input.crowding === "low") {
    out.push("Low overlap with builder namespaces (github/npm/etc).");
  }
  const enr = input.enrichment;
  if (enr?.liability === "clean") {
    out.push("No prior-use history (Wayback, certificates, DNS).");
  }
  if (input.webScreened) {
    const level = input.web?.analysis?.level;
    if (level === "clear") {
      out.push("Wider-web screen found no established use of this name.");
    } else if (level === "light") {
      out.push("Wider-web screen found only incidental mentions.");
    }
  }
  if (enr?.collision === "unlikely") {
    out.push("No exact Wikidata entity match for this name.");
  }
  if (input.signals && input.signals.radioAmbiguity === "none" && input.signals.typoRisk === "none") {
    out.push("No radio-test or typo concerns in the spelling.");
  }
  // De-duplicate while preserving order; cap at 5 for UI brevity.
  return dedupe(out).slice(0, 5);
}

function dedupe(xs: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const x of xs) {
    if (!seen.has(x)) {
      seen.add(x);
      out.push(x);
    }
  }
  return out;
}

/**
 * Convenience: combine verdict + survival evidence for a single row.
 * Lets the route avoid two passes over the same input.
 */
export function deriveAdvisory(input: VerdictInput): {
  verdict: Verdict;
  verdictReasons: string[];
  survivalEvidence: string[];
} {
  const { verdict, reasons } = deriveVerdict(input);
  return {
    verdict,
    verdictReasons: reasons,
    survivalEvidence: deriveSurvivalEvidence(input),
  };
}

/** Re-export the WebFootprintAnalysis type for callers that import from here. */
export type { WebFootprintAnalysis };
