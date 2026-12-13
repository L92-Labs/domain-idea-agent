import { describe, expect, it } from "vitest";
import {
  deriveAdvisory,
  deriveSurvivalEvidence,
  deriveVerdict,
  type VerdictInput,
} from "../src/core/verdict.ts";
import type {
  Enrichment,
  NameSignals,
  WebSearch,
} from "@domain-idea-agent/schemas";

// Reusable base input — every signal green and fully screened.
const fullyGreen: VerdictInput = {
  name: "neatcare",
  hasFreeTld: true,
  crowding: "low",
  enrichment: {
    namespaces: { github: "available", npm: "available" } as Enrichment["namespaces"],
    history: {
      hadWaybackSnapshots: false,
      firstSeenYear: null,
      hadTlsCert: false,
      resolvesNow: false,
      hasMx: false,
      probes: { wayback: "ok", crt: "ok", dns: "ok" },
    },
    collision: "unlikely",
    liability: "clean",
  },
  web: {
    resultCount: 0,
    results: [],
    analysis: {
      level: "clear",
      exactMatchCount: 0,
      distinctHostCount: 0,
      summary: "clear",
      findings: [],
      source: "ai",
    },
  },
  signals: { radioAmbiguity: "none", typoRisk: "none" },
  crossLanguageCollision: "none",
  webScreened: true,
};

function withOverrides(o: Partial<VerdictInput>): VerdictInput {
  return { ...fullyGreen, ...o };
}

describe("deriveVerdict — M2.3 determinism + reason strings", () => {
  it("returns strong-candidate when every audited signal is green", () => {
    const { verdict, reasons } = deriveVerdict(fullyGreen);
    expect(verdict).toBe("strong-candidate");
    // No reasons when nothing is wrong.
    expect(reasons).toEqual([]);
  });

  it("returns needs-caution when crowding is high (deterministic reason text)", () => {
    const { verdict, reasons } = deriveVerdict(
      withOverrides({ crowding: "high" }),
    );
    expect(verdict).toBe("needs-caution");
    expect(reasons).toContain(
      "Name is already contested across builder namespaces.",
    );
  });

  it("returns usable when crowding is medium (no high signal)", () => {
    const { verdict, reasons } = deriveVerdict(
      withOverrides({ crowding: "medium" }),
    );
    expect(verdict).toBe("usable");
    expect(reasons).toContain(
      "Some builder-namespace overlap is present.",
    );
  });

  it("returns usable when no free TLD (still usable, just not registerable as-is)", () => {
    const { verdict, reasons } = deriveVerdict(withOverrides({ hasFreeTld: false }));
    expect(verdict).toBe("usable");
    expect(reasons).toContain("No free TLD in the requested set.");
  });

  it("returns needs-caution when liability is prior_use", () => {
    const enr = { ...fullyGreen.enrichment!, liability: "prior_use" as const };
    const { verdict, reasons } = deriveVerdict(withOverrides({ enrichment: enr }));
    expect(verdict).toBe("needs-caution");
    expect(reasons).toContain(
      "Domain shows signs of prior use (Wayback, certs, or DNS).",
    );
  });

  it("returns usable when liability is unknown (withhold strong, don't penalize)", () => {
    const enr = { ...fullyGreen.enrichment!, liability: "unknown" as const };
    const { verdict, reasons } = deriveVerdict(withOverrides({ enrichment: enr }));
    expect(verdict).toBe("usable");
    expect(reasons).toContain(
      "History probes were incomplete; treat as unknown.",
    );
  });

  it("returns needs-caution when wider-web footprint is strong", () => {
    const web: WebSearch = {
      ...fullyGreen.web!,
      analysis: { ...fullyGreen.web!.analysis!, level: "strong", exactMatchCount: 3 },
    };
    const { verdict, reasons } = deriveVerdict(withOverrides({ web }));
    expect(verdict).toBe("needs-caution");
    expect(reasons).toContain(
      "Multiple established sites already use this exact name.",
    );
  });

  it("returns needs-caution when wider-web footprint is moderate", () => {
    const web: WebSearch = {
      ...fullyGreen.web!,
      analysis: { ...fullyGreen.web!.analysis!, level: "moderate", exactMatchCount: 1 },
    };
    const { verdict } = deriveVerdict(withOverrides({ web }));
    expect(verdict).toBe("needs-caution");
  });

  it("returns usable (NOT strong) when wider-web did NOT screen — honest 'unknown overlap'", () => {
    const { verdict, reasons } = deriveVerdict(withOverrides({ webScreened: false }));
    expect(verdict).toBe("usable");
    expect(reasons).toContain("Wider-web screen did not run; overlap unknown.");
  });

  it("returns needs-caution when radio ambiguity is high", () => {
    const signals: NameSignals = { radioAmbiguity: "high", typoRisk: "none" };
    const { verdict, reasons } = deriveVerdict(withOverrides({ signals }));
    expect(verdict).toBe("needs-caution");
    expect(reasons).toContain(
      "Name is hard to spell out loud (radio-test ambiguity).",
    );
  });

  it("returns needs-caution when typo risk is high", () => {
    const signals: NameSignals = { radioAmbiguity: "none", typoRisk: "high" };
    const { verdict, reasons } = deriveVerdict(withOverrides({ signals }));
    expect(verdict).toBe("needs-caution");
    expect(reasons).toContain(
      "Name contains a likely typo/stutter pattern.",
    );
  });

  it("returns needs-caution when cross-language collision is likely", () => {
    const { verdict, reasons } = deriveVerdict(
      withOverrides({ crossLanguageCollision: "likely" }),
    );
    expect(verdict).toBe("needs-caution");
    expect(reasons).toContain(
      "Name reads as an unfortunate word in another language.",
    );
  });

  it("returns usable when cross-language collision is possible (advisory, not blocking)", () => {
    const { verdict, reasons } = deriveVerdict(
      withOverrides({ crossLanguageCollision: "possible" }),
    );
    expect(verdict).toBe("usable");
    expect(reasons).toContain(
      "Name may read awkwardly in another language.",
    );
  });

  it("takes the WORST rung when multiple concerns stack", () => {
    const { verdict, reasons } = deriveVerdict(
      withOverrides({
        crowding: "high",
        crossLanguageCollision: "likely",
      }),
    );
    expect(verdict).toBe("needs-caution");
    // Both reasons are surfaced.
    expect(reasons).toContain(
      "Name is already contested across builder namespaces.",
    );
    expect(reasons).toContain(
      "Name reads as an unfortunate word in another language.",
    );
  });

  it("caps reasons at 6 entries (UI brevity)", () => {
    // Stack every concern.
    const { reasons } = deriveVerdict({
      name: "x",
      hasFreeTld: false,
      crowding: "high",
      enrichment: {
        namespaces: { github: "taken" } as Enrichment["namespaces"],
        history: {
          hadWaybackSnapshots: true,
          firstSeenYear: 2010,
          hadTlsCert: true,
          resolvesNow: true,
          hasMx: true,
          probes: { wayback: "ok", crt: "ok", dns: "ok" },
        },
        collision: "likely",
        liability: "prior_use",
      },
      web: {
        resultCount: 5,
        results: [],
        analysis: {
          level: "strong",
          exactMatchCount: 5,
          distinctHostCount: 5,
        },
      },
      signals: { radioAmbiguity: "high", typoRisk: "high" },
      crossLanguageCollision: "likely",
      webScreened: true,
    });
    expect(reasons.length).toBeLessThanOrEqual(6);
  });

  it("is deterministic: same input always yields same output", () => {
    const a = deriveVerdict(fullyGreen);
    const b = deriveVerdict(fullyGreen);
    expect(a).toEqual(b);
  });
});

describe("deriveSurvivalEvidence — M2.5 'why this name survived'", () => {
  it("lists free-signal green checks the row passed (capped at 5)", () => {
    const evidence = deriveSurvivalEvidence(fullyGreen);
    expect(evidence.length).toBeLessThanOrEqual(5);
    // The most important checks are always surfaced when present.
    expect(evidence).toContain(
      "At least one requested TLD is available to register.",
    );
    expect(evidence).toContain(
      "Low overlap with builder namespaces (github/npm/etc).",
    );
    expect(evidence).toContain(
      "No prior-use history (Wayback, certificates, DNS).",
    );
    expect(evidence).toContain(
      "Wider-web screen found no established use of this name.",
    );
  });

  it("omits evidence for signals that did not pass", () => {
    const evidence = deriveSurvivalEvidence(withOverrides({ hasFreeTld: false }));
    expect(evidence).not.toContain(
      "At least one requested TLD is available to register.",
    );
  });

  it("omits wider-web evidence when not screened (honest)", () => {
    const evidence = deriveSurvivalEvidence(withOverrides({ webScreened: false }));
    expect(evidence).not.toContain(
      "Wider-web screen found no established use of this name.",
    );
  });

  it("caps at 5 entries for UI brevity", () => {
    const evidence = deriveSurvivalEvidence(fullyGreen);
    expect(evidence.length).toBeLessThanOrEqual(5);
  });
});

describe("deriveAdvisory — combined verdict + evidence", () => {
  it("returns verdict + verdictReasons + survivalEvidence in one call", () => {
    const advisory = deriveAdvisory(fullyGreen);
    expect(advisory.verdict).toBe("strong-candidate");
    expect(Array.isArray(advisory.verdictReasons)).toBe(true);
    expect(Array.isArray(advisory.survivalEvidence)).toBe(true);
  });

  it("never includes the verdict concerns inside the survival evidence (separate concepts)", () => {
    const advisory = deriveAdvisory(withOverrides({ crowding: "high" }));
    expect(advisory.verdict).toBe("needs-caution");
    // The concern goes in verdictReasons; the survival list should NOT contain
    // "Low overlap" when crowding is high.
    expect(advisory.survivalEvidence).not.toContain(
      "Low overlap with builder namespaces (github/npm/etc).",
    );
    expect(advisory.verdictReasons).toContain(
      "Name is already contested across builder namespaces.",
    );
  });
});
