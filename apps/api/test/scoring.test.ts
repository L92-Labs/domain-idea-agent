import { describe, it, expect } from "vitest";
import {
  scoreName,
  scoreTld,
  tldTier,
  deriveCrowding,
  crowdingPenalty,
} from "../src/core/scoring.ts";

describe("tldTier", () => {
  it("ranks T1/T2/T3 from the shared CURATED slices", () => {
    expect(tldTier("com")).toBe(1);
    expect(tldTier("ai")).toBe(1);
    expect(tldTier("co")).toBe(2);
    expect(tldTier("xyz")).toBe(2);
    expect(tldTier("build")).toBe(3);
    expect(tldTier("randomtld")).toBe(3);
  });
});

describe("scoreName (TLD-independent, Jul 18 amendment)", () => {
  it("a short clean brandable name scores high", () => {
    const { score, breakdown } = scoreName({ name: "neat", brandability: 9 });
    expect(score).toBeGreaterThan(80);
    expect(breakdown.clean).toBe(10);
    expect(breakdown.length).toBe(25); // <=6 chars
    expect(breakdown.tldTier).toBeUndefined(); // no TLD component anymore
  });

  it("hyphens/digits cost the cleanliness points", () => {
    const clean = scoreName({ name: "neat", brandability: 8 });
    const dirty = scoreName({ name: "neat-1", brandability: 8 });
    expect(dirty.breakdown.clean).toBe(0);
    expect(dirty.score).toBeLessThan(clean.score);
  });

  it("low brandability lowers the score", () => {
    const hi = scoreName({ name: "lyra", brandability: 10 });
    const lo = scoreName({ name: "lyra", brandability: 0 });
    expect(hi.score).toBeGreaterThan(lo.score);
    expect(hi.breakdown.brandability).toBe(35);
    expect(lo.breakdown.brandability).toBe(0);
  });

  it("TM collision zeroes the tm component", () => {
    const tmList = new Set(["google"]);
    const hit = scoreName({ name: "google", brandability: 8, tmList });
    expect(hit.breakdown.tm).toBe(0);
  });

  it("score is bounded 0-100", () => {
    const lo = scoreName({ name: "zzzzzzqqqqx", brandability: 0 });
    const hi = scoreName({ name: "ai", brandability: 10 });
    expect(lo.score).toBeGreaterThanOrEqual(0);
    expect(hi.score).toBeLessThanOrEqual(100);
  });
});

describe("scoreTld (per-TLD score: tier base + idea fit)", () => {
  const aiIdea = "An AI note-taking app for doctors using machine learning";

  it(".com is the universal outlier", () => {
    expect(scoreTld("com", "a plain bakery website").score).toBe(95);
  });

  it("idea fit lifts a matching ending above same-tier peers", () => {
    const ai = scoreTld("ai", aiIdea);
    const io = scoreTld("io", "a bakery loyalty punch-card");
    expect(ai.ideaFit).toBe(true);
    expect(ai.score).toBe(100); // 80 tier-1 base + 20 fit, capped
    expect(io.ideaFit).toBe(false);
    expect(io.score).toBe(80); // tier-1 base, no fit bonus
    expect(ai.score).toBeGreaterThan(io.score);
  });

  it("does not treat short keywords embedded in ordinary words as idea fit", () => {
    expect(scoreTld("ai", "An email marketing tool for retail brands")).toMatchObject({
      ideaFit: false,
      score: 80,
    });
    expect(scoreTld("ai", "An AI assistant for email marketing")).toMatchObject({
      ideaFit: true,
      score: 100,
    });
  });

  it("carries user-facing meaning; unknown TLDs get none", () => {
    expect(scoreTld("dev", "x").meaning).toContain("developer");
    const unknown = scoreTld("bogustld", "x");
    expect(unknown.meaning).toBeUndefined();
    expect(unknown.score).toBe(50); // tier-3 fallback base
  });
});

describe("deriveCrowding", () => {
  it("collision likely with overlap or >=3 high-signal registries -> high", () => {
    expect(deriveCrowding({ github: "taken" }, "likely")).toBe("high");
    expect(
      deriveCrowding({ github: "taken", npm: "taken", pypi: "taken" }, "unknown"),
    ).toBe("high");
  });

  it("single overlap or standalone entity collision -> medium", () => {
    expect(deriveCrowding({ github: "taken", npm: "available" }, "unknown")).toBe("medium");
    expect(deriveCrowding({}, "likely")).toBe("medium");
  });

  it("known-free registries with 0 taken -> low", () => {
    expect(
      deriveCrowding({ github: "available", npm: "available" }, "unlikely"),
    ).toBe("low");
    expect(deriveCrowding({ github: "available" }, "unknown")).toBe("low");
  });

  it("no signal at all -> unknown, and unknown is never penalized", () => {
    expect(deriveCrowding({}, "unknown")).toBe("unknown");
    expect(deriveCrowding({ github: "unknown" }, "unknown")).toBe("unknown");
    expect(crowdingPenalty("unknown")).toBe(0);
    expect(crowdingPenalty("low")).toBe(0);
  });

  it("penalty orders high > medium > low", () => {
    expect(crowdingPenalty("high")).toBeGreaterThan(crowdingPenalty("medium"));
    expect(crowdingPenalty("medium")).toBeGreaterThan(crowdingPenalty("low"));
  });
});
