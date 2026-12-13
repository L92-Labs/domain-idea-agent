import { describe, it, expect, vi } from "vitest";
import {
  containsToxicSubstring,
  TOXIC_SUBSTRINGS_LIST,
  TRADEMARK_WORDS_LIST,
  TM_SET,
  FILTERED_KEY,
  bumpFilteredCounter,
  radioAmbiguity,
  typoRisk,
  deriveSignals,
} from "../src/core/filters.ts";

// ---- Hard filter (item 1) ----

describe("containsToxicSubstring", () => {
  it("drops names that contain a curated substring anywhere", () => {
    expect(containsToxicSubstring("foobarporn")).toBe(true);
    expect(containsToxicSubstring("shitlist")).toBe(true);
    expect(containsToxicSubstring("bitchin")).toBe(true);
    expect(containsToxicSubstring("porn")).toBe(true);
  });

  it("is case-insensitive", () => {
    expect(containsToxicSubstring("PORNhub")).toBe(true);
    expect(containsToxicSubstring("FooSHITBar")).toBe(true);
  });

  it("does NOT match innocent words that share ambiguous short tokens", () => {
    // Ambiguous short tokens ("ass", "hell", "crap", "cock", "damn") are
    // intentionally omitted so real words are not caught.
    expect(containsToxicSubstring("class")).toBe(false); // contains "ass"
    expect(containsToxicSubstring("shell")).toBe(false); // contains "hell"
    expect(containsToxicSubstring("scrap")).toBe(false); // contains "crap"
    expect(containsToxicSubstring("cockpit")).toBe(false); // contains "cock"
    expect(containsToxicSubstring("abandon")).toBe(false); // contains "damn"? no — but "abandon" is innocent
    expect(containsToxicSubstring("grass")).toBe(false); // contains "ass"
    expect(containsToxicSubstring("hello")).toBe(false);
    expect(containsToxicSubstring("neatcare")).toBe(false);
  });

  it("list is lowercased and non-empty", () => {
    expect(TOXIC_SUBSTRINGS_LIST.length).toBeGreaterThan(10);
    for (const s of TOXIC_SUBSTRINGS_LIST) {
      expect(s).toBe(s.toLowerCase());
      expect(s).toMatch(/^[a-z]+$/);
    }
  });
});

// ---- Trademark heuristic wordlist (item 2) ----

describe("TM_SET (trademark heuristic)", () => {
  it("exact-matches well-known marks (clearly non-legal heuristic)", () => {
    expect(TM_SET.has("google")).toBe(true);
    expect(TM_SET.has("stripe")).toBe(true);
    expect(TM_SET.has("cloudflare")).toBe(true);
    expect(TM_SET.has("openai")).toBe(true);
  });

  it("does NOT fuzzy-match near-misses (exact-match only)", () => {
    expect(TM_SET.has("googley")).toBe(false);
    expect(TM_SET.has("stripes")).toBe(false);
    expect(TM_SET.has("mygoogle")).toBe(false);
  });

  it("list is lowercased and non-empty", () => {
    expect(TRADEMARK_WORDS_LIST.length).toBeGreaterThan(20);
    for (const w of TRADEMARK_WORDS_LIST) {
      expect(w).toBe(w.toLowerCase());
      expect(w).toMatch(/^[a-z]+$/);
    }
  });
});

// ---- KV daily counter (item 1) ----

describe("bumpFilteredCounter", () => {
  function recorder() {
    const puts: Array<{ key: string; value: string; ttl: number | undefined }> = [];
    const kv = {
      get: vi.fn(async (_key: string) => null),
      put: vi.fn(async (key: string, value: string, options?: { expirationTtl?: number }) => {
        puts.push({ key, value, ttl: options?.expirationTtl });
      }),
    } as unknown as KVNamespace;
    return { kv, puts };
  }

  it("writes a date-sharded metrics key with the cumulative count and a TTL", async () => {
    const { kv, puts } = recorder();
    const now = new Date("2026-07-18T10:00:00Z");
    await bumpFilteredCounter(kv, 3, now);
    expect(puts).toHaveLength(1);
    expect(puts[0]!.key).toBe(FILTERED_KEY("2026-07-18"));
    expect(puts[0]!.value).toBe("3");
    expect(puts[0]!.ttl).toBeGreaterThan(0); // observability shard retention
  });

  it("accumulates onto the previous value (read-modify-write)", async () => {
    const now = new Date("2026-07-18T10:00:00Z");
    const kv = {
      get: vi.fn(async (_key: string) => "7"),
      put: vi.fn(async () => {}),
    } as unknown as KVNamespace;
    await bumpFilteredCounter(kv, 2, now);
    expect(kv.get).toHaveBeenCalledWith(FILTERED_KEY("2026-07-18"));
    expect(kv.put).toHaveBeenCalledWith(FILTERED_KEY("2026-07-18"), "9", expect.any(Object));
  });

  it("is a no-op when delta <= 0", async () => {
    const { kv, puts } = recorder();
    await bumpFilteredCounter(kv, 0);
    await bumpFilteredCounter(kv, -5);
    expect(kv.put).not.toHaveBeenCalled();
    expect(puts).toHaveLength(0);
  });

  it("swallows KV errors so a metrics write can never fail the request", async () => {
    const kv = {
      get: vi.fn(async () => {
        throw new Error("KV down");
      }),
      put: vi.fn(async () => {
        throw new Error("KV down");
      }),
    } as unknown as KVNamespace;
    await expect(bumpFilteredCounter(kv, 4)).resolves.toBeUndefined();
  });
});

// ---- Advisory signals (item 3) — never feed the base score ----

describe("radioAmbiguity (NATO-phonetic / radio test)", () => {
  it("returns 'none' for clean, unambiguous brandables", () => {
    expect(radioAmbiguity("ai")).toBe("none");
    expect(radioAmbiguity("google")).toBe("none");
    expect(radioAmbiguity("lyra")).toBe("none");
    expect(radioAmbiguity("neat")).toBe("none");
  });

  it("returns 'low' for one or two confusable adjacent pairs", () => {
    expect(radioAmbiguity("mn")).toBe("low"); // m/n pair
    expect(radioAmbiguity("ck")).toBe("low"); // c/k pair
    expect(radioAmbiguity("ci")).toBe("low"); // c before i (soft/hard)
  });

  it("returns 'high' for triple repeated letters or many pairs", () => {
    expect(radioAmbiguity("aaa")).toBe("high"); // 3+ identical run
    expect(radioAmbiguity("mnmn")).toBe("high"); // three adjacent confusable pairs
  });

  it("returns 'none' for empty input", () => {
    expect(radioAmbiguity("")).toBe("none");
  });
});

describe("typoRisk", () => {
  it("does NOT flag ordinary doubled pairs used by real brandables", () => {
    expect(typoRisk("google")).toBe("none"); // 'oo' only
    expect(typoRisk("deep")).toBe("none"); // 'ee' only
    expect(typoRisk("book")).toBe("none"); // 'oo' only
  });

  it("returns 'high' for triple+ identical letters (key-repeat stutter)", () => {
    expect(typoRisk("bookkk")).toBe("high"); // triple k
    expect(typoRisk("aaaa")).toBe("high");
  });

  it("returns 'low' for two adjacent doubled pairs without a triple", () => {
    expect(typoRisk("aabb")).toBe("low");
    expect(typoRisk("xxyy")).toBe("low");
  });

  it("returns 'none' for empty input", () => {
    expect(typoRisk("")).toBe("none");
  });
});

describe("deriveSignals", () => {
  it("combines both signals for one name", () => {
    const s = deriveSignals("bookkk");
    expect(s).toEqual({ radioAmbiguity: "high", typoRisk: "high" });
  });

  it("surfaces clean signals for a normal brandable", () => {
    expect(deriveSignals("lyra")).toEqual({ radioAmbiguity: "none", typoRisk: "none" });
  });
});
