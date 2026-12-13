import { describe, expect, it } from "vitest";
import { normalizeSearchMode } from "../src/routes/suggest.ts";

/**
 * M2.1 — searchMode normalization.
 *
 * `searchMode` is canonical. The legacy `ownableOnly` is accepted during the
 * rolling deployment: `true` <=> professional, `false`/absent <=> explore.
 * When both are supplied, `searchMode` wins. Tests pin every combination so
 * the rolling-deployment contract cannot silently drift.
 */
describe("normalizeSearchMode — M2.1 mode contract", () => {
  it("returns 'explore' by default (no fields)", () => {
    expect(normalizeSearchMode({})).toBe("explore");
  });

  it("returns 'explore' when legacy ownableOnly=false", () => {
    expect(normalizeSearchMode({ ownableOnly: false })).toBe("explore");
  });

  it("returns 'professional' when legacy ownableOnly=true", () => {
    expect(normalizeSearchMode({ ownableOnly: true })).toBe("professional");
  });

  it("returns 'explore' when searchMode='explore'", () => {
    expect(normalizeSearchMode({ searchMode: "explore" })).toBe("explore");
  });

  it("returns 'professional' when searchMode='professional'", () => {
    expect(normalizeSearchMode({ searchMode: "professional" })).toBe("professional");
  });

  it("searchMode WINS over legacy ownableOnly when both supplied (true contradiction)", () => {
    // A caller that says searchMode=explore + ownableOnly=true is migrating;
    // the canonical field wins so the new contract is honored.
    expect(normalizeSearchMode({ searchMode: "explore", ownableOnly: true })).toBe("explore");
  });

  it("searchMode WINS over legacy ownableOnly when both supplied (the other way)", () => {
    expect(normalizeSearchMode({ searchMode: "professional", ownableOnly: false })).toBe(
      "professional",
    );
  });

  it("treats undefined searchMode as 'fall back to legacy'", () => {
    expect(normalizeSearchMode({ searchMode: undefined, ownableOnly: true })).toBe("professional");
  });
});
