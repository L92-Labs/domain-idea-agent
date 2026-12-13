import { describe, it, expect, vi } from "vitest";
import { generateNames } from "../src/core/namegen.ts";
import { NAMEGEN_SYSTEM_V2, buildNamegenUserPromptV2 } from "../prompts/namegen.v2.ts";

/**
 * generateNames drives a single Kimi call via the Workers AI binding. These
 * tests pin the JSON-parsing contract — especially the crossLanguageCollision
 * field added in M1.4 item 4 — by mocking `ai.run` and asserting on the parsed
 * NameCandidate[]. No network, no real model.
 */
function makeAi(responseObject: unknown) {
  return {
    run: vi.fn(async () => ({ response: JSON.stringify(responseObject) })),
  } as unknown as Parameters<typeof generateNames>[0];
}

const baseInput = {
  idea: "a minimal habit tracker",
  count: 5,
  maxLength: 15,
  allowHyphens: false,
  language: "en",
};

describe("generateNames — crossLanguageCollision parsing (M1.4 item 4)", () => {
  it("preserves valid none/possible/likely flags from the model", async () => {
    const ai = makeAi({
      names: [
        { name: "streaq", brandability: 9, crossLanguageCollision: "none", rationale: "A compact coined name for keeping a streak moving." },
        { name: "nudge", brandability: 7, crossLanguageCollision: "possible" },
        { name: "minmo", brandability: 8, crossLanguageCollision: "likely" },
      ],
    });
    const out = await generateNames(ai, "model", baseInput);
    expect(out).toEqual([
      { name: "streaq", brandability: 9, crossLanguageCollision: "none", rationale: "A compact coined name for keeping a streak moving." },
      { name: "nudge", brandability: 7, crossLanguageCollision: "possible" },
      { name: "minmo", brandability: 8, crossLanguageCollision: "likely" },
    ]);
  });

  it("treats an absent field as undefined (backward compatible)", async () => {
    const ai = makeAi({
      names: [{ name: "habitly", brandability: 8 }],
    });
    const out = await generateNames(ai, "model", baseInput);
    expect(out).toHaveLength(1);
    expect(out[0]).toEqual({ name: "habitly", brandability: 8 });
    expect(out[0]!.crossLanguageCollision).toBeUndefined();
  });

  it("drops an unknown crossLanguageCollision value (coerces to undefined)", async () => {
    const ai = makeAi({
      names: [
        { name: "dailydo", brandability: 6, crossLanguageCollision: "maybe" },
        { name: "minmo", brandability: 7, crossLanguageCollision: 42 },
      ],
    });
    const out = await generateNames(ai, "model", baseInput);
    expect(out).toEqual([
      { name: "dailydo", brandability: 6 },
      { name: "minmo", brandability: 7 },
    ]);
    for (const c of out) expect(c.crossLanguageCollision).toBeUndefined();
  });

  it("trims and bounds the optional naming rationale", async () => {
    const ai = makeAi({
      names: [{ name: "dayfold", brandability: 8, rationale: `  ${"x".repeat(300)}  ` }],
    });
    const out = await generateNames(ai, "model", baseInput);
    expect(out[0]!.rationale).toHaveLength(240);
  });

  it("still parses names returned as a bare array (no envelope)", async () => {
    const ai = makeAi([
      { name: "streaq", brandability: 9, crossLanguageCollision: "likely" },
    ]);
    const out = await generateNames(ai, "model", baseInput);
    expect(out).toEqual([
      { name: "streaq", brandability: 9, crossLanguageCollision: "likely" },
    ]);
  });

  it("normalizes/dedupes and rejects names that violate constraints", async () => {
    const ai = makeAi({
      names: [
        { name: "NeatCare", brandability: 9 }, // uppercased -> normalized to neatcare
        { name: "neatcare", brandability: 8 }, // duplicate of normalized -> deduped
        { name: "foo-bar", brandability: 7 }, // hyphen rejected (allowHyphens=false)
        { name: "x".repeat(20), brandability: 6 }, // longer than maxLength -> rejected
      ],
    });
    const out = await generateNames(ai, "model", { ...baseInput, maxLength: 15 });
    expect(out.map((c) => c.name)).toEqual(["neatcare"]);
  });
});

describe("namegen v2 prompt", () => {
  it("requires modern, diverse names and plain-language rationales", () => {
    expect(NAMEGEN_SYSTEM_V2).toMatch(/familiar, modern language/i);
    expect(NAMEGEN_SYSTEM_V2).toMatch(/DIVERSE set of naming devices/i);
    expect(NAMEGEN_SYSTEM_V2).toMatch(/plain, concrete language/i);
    expect(NAMEGEN_SYSTEM_V2).toMatch(/past-tense/i);
  });

  it("carries the brief, constraints, and rejected-pattern feedback", () => {
    const prompt = buildNamegenUserPromptV2({
      ...baseInput,
      avoid: [{ name: "oldname", reason: "generic suffix" }],
    });
    expect(prompt).toContain(baseInput.idea);
    expect(prompt).toContain("count=5");
    expect(prompt).toContain("oldname: generic suffix");
    expect(prompt).toMatch(/several naming devices/i);
  });
});
