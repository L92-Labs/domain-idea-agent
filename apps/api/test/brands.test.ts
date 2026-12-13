import { describe, expect, it } from "vitest";
import {
  boundedLevenshtein,
  deriveTmProximity,
  jaro,
} from "../src/core/brands.ts";
import { deriveSignals } from "../src/core/filters.ts";
import { deriveVerdict } from "../src/core/verdict.ts";
import type { NameSignals } from "../src/core/filters.ts";

/**
 * T6 — trademark proximity: deterministic, corpus-based, advisory only.
 */

describe("boundedLevenshtein", () => {
  it("computes exact distances within the cap", () => {
    expect(boundedLevenshtein("notion", "notion", 2)).toBe(0);
    expect(boundedLevenshtein("notion", "notion1", 2)).toBe(1);
    expect(boundedLevenshtein("kitten", "sitting", 3)).toBe(3);
  });

  it("bails out above the cap without computing the full matrix", () => {
    expect(boundedLevenshtein("kitten", "sitting", 2)).toBe(3); // max+1
    expect(boundedLevenshtein("abcdefgh", "xyz", 2)).toBe(3);
  });
});

describe("jaro", () => {
  it("scores identical strings 1 and disjoint strings 0", () => {
    expect(jaro("stripe", "stripe")).toBe(1);
    expect(jaro("xyz", "abc")).toBe(0);
  });
});

describe("deriveTmProximity", () => {
  it("flags exact corpus hits as high", () => {
    expect(deriveTmProximity("notion")).toEqual({ level: "high", match: "notion" });
    expect(deriveTmProximity("STRIPE")).toEqual({ level: "high", match: "stripe" });
  });

  it("flags affix containment as high (notionly / mediu)", () => {
    expect(deriveTmProximity("notionly")).toEqual({ level: "high", match: "notion" });
    const mediu = deriveTmProximity("mediu");
    expect(mediu.level).toBe("high");
  });

  it("treats pure infix coincidences as low (2 edits), not high", () => {
    // cramps → ramps → ramp = 2 deletions. Genuinely 2 edits from a corpus
    // mark, so "low" is the honest ceiling; only affix hits flag high.
    const result = deriveTmProximity("cramps");
    expect(result.level).toBe("low");
  });

  it("flags 1-edit distance as high for names ≥4 chars", () => {
    // fazebook = 1 substitution from facebook → high.
    expect(deriveTmProximity("fazebook").level).toBe("high");
    expect(deriveTmProximity("shopif").level).toBe("high"); // deletion = 1 edit
  });

  it("flags 2-edit / Jaro-close names as low", () => {
    // strypey vs stripe: 1 substitution + 1 insertion = 2 edits → low.
    const result = deriveTmProximity("strypey");
    expect(result.level).toBe("low");
    expect(result.match).toBe("stripe");
  });

  it("leaves clean brandable names alone", () => {
    expect(deriveTmProximity("namera").level).toBe("none");
    expect(deriveTmProximity("zylo").level).toBe("none");
    expect(deriveTmProximity("vellum").level).toBe("none");
  });

  it("ignores very short names", () => {
    expect(deriveTmProximity("ab").level).toBe("none");
  });
});

describe("deriveSignals integration", () => {
  it("attaches tmProximity only when non-none", () => {
    const flagged = deriveSignals("notionly");
    expect(flagged.tmProximity).toEqual({ level: "high", match: "notion" });

    const clean = deriveSignals("namera");
    expect(clean.tmProximity).toBeUndefined();
    expect(clean.radioAmbiguity).toBeDefined();
    expect(clean.typoRisk).toBeDefined();
  });
});

describe("verdict integration", () => {
  const BASE = {
    name: "test",
    hasFreeTld: true,
    crowding: "low",
    enrichment: null,
    web: undefined,
    webScreened: false,
    crossLanguageCollision: undefined,
  } as const;

  it("high proximity → needs-caution with the brand named", () => {
    const signals: NameSignals = {
      radioAmbiguity: "none",
      typoRisk: "none",
      tmProximity: { level: "high", match: "notion" },
    };
    const out = deriveVerdict({ ...BASE, signals });
    expect(out.verdict).toBe("needs-caution");
    expect(out.reasons.some((r) => r.includes('"notion"'))).toBe(true);
  });

  it("low proximity → usable hint", () => {
    const signals: NameSignals = {
      radioAmbiguity: "none",
      typoRisk: "none",
      tmProximity: { level: "low", match: "facebook" },
    };
    const out = deriveVerdict({ ...BASE, signals });
    expect(out.verdict).toBe("usable");
    expect(out.reasons.some((r) => r.includes("facebook"))).toBe(true);
  });
});
