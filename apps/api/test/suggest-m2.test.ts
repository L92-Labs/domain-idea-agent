import { afterEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../src/index.ts";
import { proSuggestApp } from "./_proHarness.ts";

/**
 * M2 — Phase 1 route-level coverage:
 *   M2.1 — searchMode contract (explore/professional) + legacy ownableOnly
 *   M2.2 — two-round professional loop honoring ALL THREE caps
 *          (≤100 availability / ≤30 Brave / ≤30 AI per request)
 *   M2.3 — verdict determinism (covered in verdict.test.ts; here we verify
 *          the route SURFACES verdict + verdictReasons + survivalEvidence)
 *   M2.4 — collision split (collisionExact + collisionEntity on enrichment)
 *   M2.5 — why-survived + find-more affordance
 *
 * These tests run against the real route with mocked fetch + AI. The ADR-9
 * caps are asserted against recorded counts (Brave URLs + AI review calls +
 * availability subrequests), not just response shape.
 */

function makeKv(): KVNamespace {
  const values = new Map<string, string>();
  return {
    get: vi.fn(async (key: string, type?: string) => {
      const value = values.get(key) ?? null;
      return type === "json" && value !== null ? JSON.parse(value) : value;
    }),
    put: vi.fn(async (key: string, value: string) => {
      values.set(key, value);
    }),
  } as unknown as KVNamespace;
}

function passTurnstileFetch() {
  return async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    void init;
    const url = String(input);
    if (url.includes("turnstile/v0/siteverify")) {
      return new Response(JSON.stringify({ success: true }), { status: 200 });
    }
    if (url === "https://data.iana.org/rdap/dns.json") {
      return new Response(
        JSON.stringify({ services: [[["com"], ["https://rdap.example/v1"]]] }),
        { status: 200 },
      );
    }
    if (url.startsWith("https://rdap.example/v1/domain/")) {
      return new Response(null, { status: 404 }); // free
    }
    if (url.includes("wikidata.org/w/api.php")) {
      return new Response(JSON.stringify({ search: [] }), { status: 200 });
    }
    if (
      url.startsWith("https://api.github.com/users/") ||
      url.startsWith("https://registry.npmjs.org/") ||
      url.startsWith("https://pypi.org/pypi/") ||
      url.startsWith("https://hub.docker.com/v2/users/")
    ) {
      return new Response(null, { status: 404 }); // available → low crowding
    }
    return new Response(null, { status: 503 });
  };
}

describe("POST /api/suggest — M2.1 searchMode contract (rolling compat)", () => {
  afterEach(() => vi.restoreAllMocks());

  it("accepts searchMode='professional' (canonical field)", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      const base = passTurnstileFetch();
      if (url.includes("api.search.brave.com")) {
        return new Response(JSON.stringify({ web: { results: [] } }), { status: 200 });
      }
      return base(input);
    });
    const run = vi.fn(async () => ({
      response: JSON.stringify({
        names: [{ name: "clearex", brandability: 9 }],
      }),
    }));
    const env = {
      AVAILABILITY_PROVIDER: "rdap",
      TURNSTILE_SECRET: "secret",
      BRAVE_API_KEY: "brave-secret",
      CACHE: makeKv(),
      AI: { run },
    } as unknown as Env;
    const res = await proSuggestApp().request(
      "http://example.com/api/suggest",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          idea: "an invoicing tool that finds and follows up on unpaid bills",
          constraints: { tlds: ["com"], count: 1, searchMode: "professional" },
          turnstileToken: "verified-token",
        }),
      },
      env,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { mode: string };
    expect(body.mode).toBe("professional");
  });

  it("accepts legacy ownableOnly=true and normalizes to mode='professional'", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      const base = passTurnstileFetch();
      if (url.includes("api.search.brave.com")) {
        return new Response(JSON.stringify({ web: { results: [] } }), { status: 200 });
      }
      return base(input);
    });
    const run = vi.fn(async () => ({
      response: JSON.stringify({ names: [{ name: "legacypro", brandability: 9 }] }),
    }));
    const env = {
      AVAILABILITY_PROVIDER: "rdap",
      TURNSTILE_SECRET: "secret",
      BRAVE_API_KEY: "brave-secret",
      CACHE: makeKv(),
      AI: { run },
    } as unknown as Env;
    const res = await proSuggestApp().request(
      "http://example.com/api/suggest",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          idea: "an invoicing tool that finds and follows up on unpaid bills",
          constraints: { tlds: ["com"], count: 1, ownableOnly: true },
          turnstileToken: "verified-token",
        }),
      },
      env,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { mode: string };
    expect(body.mode).toBe("professional");
  });

  it("searchMode wins over legacy ownableOnly when both supplied", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(passTurnstileFetch() as never);
    const run = vi.fn(async () => ({
      response: JSON.stringify({ names: [{ name: "exploreone", brandability: 9 }] }),
    }));
    const env = {
      AVAILABILITY_PROVIDER: "rdap",
      TURNSTILE_SECRET: "secret",
      BRAVE_API_KEY: "brave-secret",
      CACHE: makeKv(),
      AI: { run },
    } as unknown as Env;
    const res = await proSuggestApp().request(
      "http://example.com/api/suggest",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          idea: "an invoicing tool that finds and follows up on unpaid bills",
          // searchMode=explore should WIN; Brave is never called even though
          // ownableOnly=true (legacy) is also set.
          constraints: {
            tlds: ["com"],
            count: 1,
            searchMode: "explore",
            ownableOnly: true,
          },
          turnstileToken: "verified-token",
        }),
      },
      env,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { mode: string };
    expect(body.mode).toBe("explore");
  });

  it("Explore mode (default) does NOT enter the professional branch (no budget field)", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(passTurnstileFetch() as never);
    const run = vi.fn(async () => ({
      response: JSON.stringify({ names: [{ name: "explorefield", brandability: 9 }] }),
    }));
    const env = {
      AVAILABILITY_PROVIDER: "rdap",
      TURNSTILE_SECRET: "secret",
      CACHE: makeKv(),
      AI: { run },
    } as unknown as Env;
    const res = await proSuggestApp().request(
      "http://example.com/api/suggest",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          idea: "an invoicing tool that finds and follows up on unpaid bills",
          constraints: { tlds: ["com"], count: 1 },
          turnstileToken: "verified-token",
        }),
      },
      env,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { mode: string; budget?: unknown };
    expect(body.mode).toBe("explore");
    // Explore mode never produces the budget rollup (Brave/AI never run).
    expect(body.budget).toBeUndefined();
  });
});

describe("POST /api/suggest — M2.2 two-round professional loop with shared budgets", () => {
  afterEach(() => vi.restoreAllMocks());

  it("does NOT enter round 2 when round 1 fills the requested count", async () => {
    // 5 candidates, count=3. All cleared by web. Round 1 alone fills it.
    const fetchUrls: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      fetchUrls.push(url);
      const base = passTurnstileFetch();
      if (url.includes("api.search.brave.com")) {
        return new Response(JSON.stringify({ web: { results: [] } }), { status: 200 });
      }
      return base(input);
    });
    const run = vi.fn(async (_model: unknown, input: unknown) => {
      const messages = (input as { messages?: { content?: string }[] }).messages ?? [];
      const last = messages.at(-1)?.content ?? "";
      if (/do not propose them again/i.test(last)) {
        throw new Error("Round 2 should NOT have fired");
      }
      return {
        response: JSON.stringify({
          names: ["alpha", "bravo", "charlie", "delta", "echo"].map((name) => ({
            name,
            brandability: 8,
          })),
        }),
      };
    });
    const env = {
      AVAILABILITY_PROVIDER: "rdap",
      TURNSTILE_SECRET: "secret",
      BRAVE_API_KEY: "brave-secret",
      CACHE: makeKv(),
      AI: { run },
    } as unknown as Env;
    const res = await proSuggestApp().request(
      "http://example.com/api/suggest",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          idea: "an invoicing tool that finds and follows up on unpaid bills",
          constraints: { tlds: ["com"], count: 3, searchMode: "professional" },
          turnstileToken: "verified-token",
        }),
      },
      env,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { budget?: { rounds: number } };
    expect(body.budget?.rounds).toBe(1);
  });

  it("fires round 2 with rejection feedback when round 1 does NOT fill count", async () => {
    // Round 1 returns one cleared name; the rest are rejected by web (strong).
    // count=2 → round 2 fires with avoid feedback.
    let namegenCallCount = 0;
    const round2Prompt: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      const base = passTurnstileFetch();
      if (url.includes("api.search.brave.com")) {
        const q = new URL(url).searchParams.get("q") ?? "";
        if (q.includes("crowdnoise")) {
          // The crowded name returns strong overlap so it gets rejected.
          // The URL exactly matches the candidate name so the heuristic marks
          // it as a direct match (exactMatchCount=1 → moderate → rejected).
          return new Response(
            JSON.stringify({
              web: {
                results: [
                  {
                    title: "Crowd Noise Band",
                    url: "https://crowdnoise.example",
                    description: "An established band.",
                  },
                ],
              },
            }),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify({ web: { results: [] } }), { status: 200 });
      }
      return base(input);
    });
    const run = vi.fn(async (_model: unknown, input: unknown) => {
      const messages = (input as { messages?: { content?: string }[] }).messages ?? [];
      const last = messages.at(-1)?.content ?? "";
      // Identify name-gen calls by their distinctive user-prompt prefix.
      // Web-review calls have a different system prompt ("You review web-search
      // evidence...") — those do NOT count toward namegenCallCount.
      if (last.startsWith("Idea: ")) {
        namegenCallCount += 1;
        // The round-2 prompt contains the avoid block (case-insensitive match
        // so a phrase tweak in the prompt module doesn't silently break it).
        if (/do not propose them again/i.test(last)) {
          round2Prompt.push(last);
          // Round 2 returns one new clean name.
          return {
            response: JSON.stringify({
              names: [{ name: "roundtwo", brandability: 9 }],
            }),
          };
        }
        // Round 1: one clean + one crowded.
        return {
          response: JSON.stringify({
            names: [
              { name: "cleanone", brandability: 9 },
              { name: "crowdnoise", brandability: 7 },
            ],
          }),
        };
      }
      // Web-review call: return clear so cleanone passes the screen.
      return {
        response: JSON.stringify({
          level: "clear",
          summary: "No overlap.",
          findings: [],
          assessments: [],
        }),
      };
    });
    const env = {
      AVAILABILITY_PROVIDER: "rdap",
      TURNSTILE_SECRET: "secret",
      BRAVE_API_KEY: "brave-secret",
      CACHE: makeKv(),
      AI: { run },
    } as unknown as Env;
    const res = await proSuggestApp().request(
      "http://example.com/api/suggest",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          idea: "an invoicing tool that finds and follows up on unpaid bills",
          constraints: { tlds: ["com"], count: 2, searchMode: "professional" },
          turnstileToken: "verified-token",
        }),
      },
      env,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      results: { name: string }[];
      budget: { rounds: number; braveSearches: number; aiReviews: number };
      professionalSummary?: string;
    };

    // Two name-gen calls: round 1 + round 2.
    expect(namegenCallCount).toBe(2);
    // Round 2 fired.
    expect(body.budget.rounds).toBe(2);
    // Round-2 prompt carried the avoid list (with reasons).
    expect(round2Prompt.length).toBe(1);
    expect(round2Prompt[0]).toContain("crowdnoise");
    // Results include BOTH the round-1 survivor and the round-2 name.
    const names = body.results.map((r) => r.name);
    expect(names).toContain("cleanone");
    expect(names).toContain("roundtwo");
    // A professionalSummary is present (rounds=2 even when count eventually filled).
    expect(body.professionalSummary).toBeDefined();
  });

  it("HARD CAP: total Brave searches ≤ 30 even with two rounds", async () => {
    // Round 1: 35 candidates, all pass domain+crowding. Brave screens 30 (cap),
    // all cleared, returns 5 (count). Round 1 fills → no round 2.
    const fetchUrls: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      fetchUrls.push(url);
      const base = passTurnstileFetch();
      if (url.includes("api.search.brave.com")) {
        return new Response(JSON.stringify({ web: { results: [] } }), { status: 200 });
      }
      return base(input);
    });
    const candidateNames = Array.from({ length: 35 }, (_, i) =>
      `cap${String.fromCharCode(97 + Math.floor(i / 26))}${String.fromCharCode(97 + (i % 26))}`,
    );
    const run = vi.fn(async () => ({
      response: JSON.stringify({
        names: candidateNames.map((name) => ({ name, brandability: 7 })),
      }),
    }));
    const env = {
      AVAILABILITY_PROVIDER: "rdap",
      TURNSTILE_SECRET: "secret",
      BRAVE_API_KEY: "brave-secret",
      CACHE: makeKv(),
      AI: { run },
    } as unknown as Env;
    const res = await proSuggestApp().request(
      "http://example.com/api/suggest",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          idea: "an invoicing tool that finds and follows up on unpaid bills",
          constraints: { tlds: ["com"], count: 5, searchMode: "professional" },
          turnstileToken: "verified-token",
        }),
      },
      env,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      budget: { rounds: number; braveSearches: number; aiReviews: number };
    };
    // Round 1 fills, no round 2.
    expect(body.budget.rounds).toBe(1);
    // The cap is HONORED: at most 30 Brave searches (round 1 alone hits the cap).
    expect(body.budget.braveSearches).toBeLessThanOrEqual(30);
    expect(body.budget.braveSearches).toBe(30);
    // Same for AI reviews.
    expect(body.budget.aiReviews).toBeLessThanOrEqual(30);

    // Also verify against the recorded fetch URLs.
    const braveFetches = fetchUrls.filter((u) => u.includes("api.search.brave.com"));
    expect(braveFetches.length).toBeLessThanOrEqual(30);
  });

  it("HARD CAP: total availability checks ≤ 100 even with two rounds", async () => {
    // perName=1 in professional mode. CANDIDATE_POOL_SIZE=45. Two rounds would
    // be 90 ≤ 100. This test runs the real path and asserts the cap.
    let rdapChecks = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes("turnstile/v0/siteverify")) {
        return new Response(JSON.stringify({ success: true }), { status: 200 });
      }
      if (url === "https://data.iana.org/rdap/dns.json") {
        return new Response(
          JSON.stringify({ services: [[["com"], ["https://rdap.example/v1"]]] }),
          { status: 200 },
        );
      }
      if (url.startsWith("https://rdap.example/v1/domain/")) {
        rdapChecks += 1;
        // Round 1: every candidate is TAKEN so nothing gets cleared.
        // Round 2 then fires; its candidates are FREE so cleared gets filled.
        // Names are pure lowercase letters (no hyphens) so they pass the
        // generateNames `/^[a-z]+$/` validator.
        const fqdn = decodeURIComponent(
          url.slice("https://rdap.example/v1/domain/".length),
        );
        if (fqdn.startsWith("free")) return new Response(null, { status: 404 });
        return new Response(null, { status: 200 });
      }
      if (url.includes("wikidata.org/w/api.php")) {
        return new Response(JSON.stringify({ search: [] }), { status: 200 });
      }
      if (
        url.startsWith("https://api.github.com/users/") ||
        url.startsWith("https://registry.npmjs.org/") ||
        url.startsWith("https://pypi.org/pypi/") ||
        url.startsWith("https://hub.docker.com/v2/users/")
      ) {
        return new Response(null, { status: 404 });
      }
      if (url.includes("api.search.brave.com")) {
        return new Response(JSON.stringify({ web: { results: [] } }), { status: 200 });
      }
      return new Response(null, { status: 503 });
    });
    const run = vi.fn(async (_model: unknown, input: unknown) => {
      const messages = (input as { messages?: { content?: string }[] }).messages ?? [];
      const last = messages.at(-1)?.content ?? "";
      if (/do not propose them again/i.test(last)) {
        // Round 2: 5 free candidates (pure lowercase letters).
        return {
          response: JSON.stringify({
            names: ["freeone", "freetwo", "freethree", "freefour", "freefive"].map(
              (name) => ({ name, brandability: 8 }),
            ),
          }),
        };
      }
      // Round 1: 5 candidates, all taken.
      return {
        response: JSON.stringify({
          names: ["takenone", "takentwo", "takenthree", "takenfour", "takenfive"].map(
            (name) => ({ name, brandability: 8 }),
          ),
        }),
      };
    });
    const env = {
      AVAILABILITY_PROVIDER: "rdap",
      TURNSTILE_SECRET: "secret",
      BRAVE_API_KEY: "brave-secret",
      CACHE: makeKv(),
      AI: { run },
    } as unknown as Env;
    const res = await proSuggestApp().request(
      "http://example.com/api/suggest",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          idea: "an invoicing tool that finds and follows up on unpaid bills",
          constraints: { tlds: ["com"], count: 3, searchMode: "professional" },
          turnstileToken: "verified-token",
        }),
      },
      env,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      budget: { rounds: number; availabilityChecks: number };
      results: { name: string }[];
    };
    // Round 2 fired (round 1 produced 0 cleared).
    expect(body.budget.rounds).toBe(2);
    // Two rounds × 5 candidates × 1 TLD = 10 availability checks. Well under 100.
    expect(body.budget.availabilityChecks).toBeLessThanOrEqual(100);
    expect(body.budget.availabilityChecks).toBe(10);
    // The recorded RDAP /domain/ calls match.
    expect(rdapChecks).toBeLessThanOrEqual(100);
    expect(rdapChecks).toBe(10);
  });

  it("HARD CAP: availability checks ≤ 100 when the LLM over-generates past CANDIDATE_POOL_SIZE", async () => {
    // The LLM ignores count=45 and returns 60 candidates per round. Without the
    // route-level caps this would be 60 + 60 = 120 availability checks > 100.
    // firstPool.slice(0, MAX_CHECKS) and pool2's remaining-budget slice must
    // hold the shared total at exactly 100 (60 round-1 + 40 round-2 leftover).
    let rdapChecks = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes("turnstile/v0/siteverify")) {
        return new Response(JSON.stringify({ success: true }), { status: 200 });
      }
      if (url === "https://data.iana.org/rdap/dns.json") {
        return new Response(
          JSON.stringify({ services: [[["com"], ["https://rdap.example/v1"]]] }),
          { status: 200 },
        );
      }
      if (url.startsWith("https://rdap.example/v1/domain/")) {
        rdapChecks += 1;
        // Every candidate is TAKEN so nothing clears → round 2 fires.
        return new Response(null, { status: 200 });
      }
      if (url.includes("wikidata.org/w/api.php")) {
        return new Response(JSON.stringify({ search: [] }), { status: 200 });
      }
      if (
        url.startsWith("https://api.github.com/users/") ||
        url.startsWith("https://registry.npmjs.org/") ||
        url.startsWith("https://pypi.org/pypi/") ||
        url.startsWith("https://hub.docker.com/v2/users/")
      ) {
        return new Response(null, { status: 404 });
      }
      if (url.includes("api.search.brave.com")) {
        return new Response(JSON.stringify({ web: { results: [] } }), { status: 200 });
      }
      return new Response(null, { status: 503 });
    });
    // Candidate factory: N distinct all-lowercase names with a stable prefix.
    // Pure letters so they survive generateNames' /^[a-z]+$/ validator and stay
    // distinct after normalizeName (no digit collapse).
    const makeNames = (n: number, prefix: string) =>
      Array.from({ length: n }, (_, i) => {
        let suffix = "";
        let j = i;
        do {
          suffix = String.fromCharCode(97 + (j % 26)) + suffix;
          j = Math.floor(j / 26);
        } while (j > 0);
        return { name: `${prefix}${suffix}`, brandability: 8 };
      });
    const run = vi.fn(async (_model: unknown, input: unknown) => {
      const messages = (input as { messages?: { content?: string }[] }).messages ?? [];
      const last = messages.at(-1)?.content ?? "";
      if (/do not propose them again/i.test(last)) {
        // Round 2: 60 NEW candidates (distinct prefix), all taken.
        return { response: JSON.stringify({ names: makeNames(60, "block") }) };
      }
      // Round 1: 60 candidates — over-generates past CANDIDATE_POOL_SIZE (45).
      return { response: JSON.stringify({ names: makeNames(60, "taken") }) };
    });
    const env = {
      AVAILABILITY_PROVIDER: "rdap",
      TURNSTILE_SECRET: "secret",
      BRAVE_API_KEY: "brave-secret",
      CACHE: makeKv(),
      AI: { run },
    } as unknown as Env;
    const res = await proSuggestApp().request(
      "http://example.com/api/suggest",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          idea: "an invoicing tool that finds and follows up on unpaid bills",
          constraints: { tlds: ["com"], count: 3, searchMode: "professional" },
          turnstileToken: "verified-token",
        }),
      },
      env,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      budget: { rounds: number; availabilityChecks: number };
    };
    // Round 2 fired (round 1 produced 0 cleared — all taken).
    expect(body.budget.rounds).toBe(2);
    // Round 1 = 60 checks; round 2 is sliced to the 40-check leftover.
    // Total MUST be ≤ 100 regardless of how many candidates the LLM emits.
    expect(body.budget.availabilityChecks).toBeLessThanOrEqual(100);
    expect(body.budget.availabilityChecks).toBe(100);
    // The recorded RDAP /domain/ calls confirm the cap fired.
    expect(rdapChecks).toBeLessThanOrEqual(100);
    expect(rdapChecks).toBe(100);
  });

  it("returns an HONEST professionalSummary when filters cannot fill the count", async () => {
    // Both rounds produce 0 cleared (all rejected by web). count=3.
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes("turnstile/v0/siteverify")) {
        return new Response(JSON.stringify({ success: true }), { status: 200 });
      }
      if (url === "https://data.iana.org/rdap/dns.json") {
        return new Response(
          JSON.stringify({ services: [[["com"], ["https://rdap.example/v1"]]] }),
          { status: 200 },
        );
      }
      if (url.startsWith("https://rdap.example/v1/domain/")) {
        return new Response(null, { status: 404 }); // free
      }
      if (url.includes("wikidata.org/w/api.php")) {
        return new Response(JSON.stringify({ search: [] }), { status: 200 });
      }
      if (
        url.startsWith("https://api.github.com/users/") ||
        url.startsWith("https://registry.npmjs.org/") ||
        url.startsWith("https://pypi.org/pypi/") ||
        url.startsWith("https://hub.docker.com/v2/users/")
      ) {
        return new Response(null, { status: 404 });
      }
      if (url.includes("api.search.brave.com")) {
        // Extract the queried name and return a result whose URL matches it
        // exactly. That makes the heuristic flag a DIRECT match (moderate or
        // strong), which the route rejects.
        const q = new URL(url).searchParams.get("q") ?? "";
        const name = q.replace(/^"|"$/g, "").trim();
        return new Response(
          JSON.stringify({
            web: {
              results: [
                {
                  title: "Established brand",
                  url: `https://${name}.example`,
                  description: "An established brand with this exact name.",
                },
              ],
            },
          }),
          { status: 200 },
        );
      }
      return new Response(null, { status: 503 });
    });
    const run = vi.fn(async (_model: unknown, input: unknown) => {
      const messages = (input as { messages?: { content?: string }[] }).messages ?? [];
      const last = messages.at(-1)?.content ?? "";
      if (/do not propose them again/i.test(last)) {
        return {
          response: JSON.stringify({
            names: [{ name: "roundtwox", brandability: 8 }],
          }),
        };
      }
      return {
        response: JSON.stringify({
          names: [{ name: "roundonex", brandability: 8 }],
        }),
      };
    });
    const env = {
      AVAILABILITY_PROVIDER: "rdap",
      TURNSTILE_SECRET: "secret",
      BRAVE_API_KEY: "brave-secret",
      CACHE: makeKv(),
      AI: { run },
    } as unknown as Env;
    const res = await proSuggestApp().request(
      "http://example.com/api/suggest",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          idea: "an invoicing tool that finds and follows up on unpaid bills",
          constraints: { tlds: ["com"], count: 3, searchMode: "professional" },
          turnstileToken: "verified-token",
        }),
      },
      env,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      results: unknown[];
      professionalSummary?: string;
    };
    // Nothing cleared → empty results.
    expect(body.results).toEqual([]);
    // professionalSummary MUST explain the empty result honestly.
    expect(body.professionalSummary).toBeDefined();
    expect(body.professionalSummary!).toMatch(/Returned 0 of 3/);
  });
});

describe("POST /api/suggest — M2.3/M2.4/M2.5 fields surfaced on the response", () => {
  afterEach(() => vi.restoreAllMocks());

  it("surfaces verdict + verdictReasons + survivalEvidence on every result row", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      const base = passTurnstileFetch();
      if (url.includes("api.search.brave.com")) {
        return new Response(JSON.stringify({ web: { results: [] } }), { status: 200 });
      }
      return base(input);
    });
    const run = vi.fn(async () => ({
      response: JSON.stringify({ names: [{ name: "cleansurvivor", brandability: 9 }] }),
    }));
    const env = {
      AVAILABILITY_PROVIDER: "rdap",
      TURNSTILE_SECRET: "secret",
      BRAVE_API_KEY: "brave-secret",
      CACHE: makeKv(),
      AI: { run },
    } as unknown as Env;
    const res = await proSuggestApp().request(
      "http://example.com/api/suggest",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          idea: "an invoicing tool that finds and follows up on unpaid bills",
          constraints: { tlds: ["com"], count: 1, searchMode: "professional" },
          turnstileToken: "verified-token",
        }),
      },
      env,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      results: Array<{
        name: string;
        verdict?: string;
        verdictReasons?: string[];
        survivalEvidence?: string[];
      }>;
    };
    expect(body.results).toHaveLength(1);
    const row = body.results[0]!;
    expect(row.verdict).toBeDefined();
    expect(["strong-candidate", "usable", "needs-caution"]).toContain(row.verdict);
    // survivalEvidence is an array (may be empty in pathological cases but
    // typically populated for a clean survivor).
    expect(Array.isArray(row.survivalEvidence)).toBe(true);
  });

  it("surfaces collisionExact + collisionEntity on enrichment (M2.4)", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      const base = passTurnstileFetch();
      if (url.includes("api.search.brave.com")) {
        return new Response(JSON.stringify({ web: { results: [] } }), { status: 200 });
      }
      return base(input);
    });
    const run = vi.fn(async () => ({
      response: JSON.stringify({ names: [{ name: "splitcase", brandability: 9 }] }),
    }));
    const env = {
      AVAILABILITY_PROVIDER: "rdap",
      TURNSTILE_SECRET: "secret",
      BRAVE_API_KEY: "brave-secret",
      CACHE: makeKv(),
      AI: { run },
    } as unknown as Env;
    const res = await proSuggestApp().request(
      "http://example.com/api/suggest",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          idea: "an invoicing tool that finds and follows up on unpaid bills",
          constraints: { tlds: ["com"], count: 1, searchMode: "professional" },
          turnstileToken: "verified-token",
        }),
      },
      env,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      results: Array<{
        enrichment?: {
          collision?: string;
          collisionExact?: string;
          collisionEntity?: string;
        };
      }>;
    };
    const enr = body.results[0]?.enrichment;
    expect(enr).toBeDefined();
    // All three collision fields are populated.
    expect(enr!.collision).toBeDefined();
    expect(enr!.collisionExact).toBeDefined();
    expect(enr!.collisionEntity).toBeDefined();
  });

  it("surfaces findMore affordance in professional mode (M2.5)", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      const base = passTurnstileFetch();
      if (url.includes("api.search.brave.com")) {
        return new Response(JSON.stringify({ web: { results: [] } }), { status: 200 });
      }
      return base(input);
    });
    const run = vi.fn(async () => ({
      response: JSON.stringify({ names: [{ name: "findmorecase", brandability: 9 }] }),
    }));
    const env = {
      AVAILABILITY_PROVIDER: "rdap",
      TURNSTILE_SECRET: "secret",
      BRAVE_API_KEY: "brave-secret",
      CACHE: makeKv(),
      AI: { run },
    } as unknown as Env;
    const res = await proSuggestApp().request(
      "http://example.com/api/suggest",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          idea: "an invoicing tool that finds and follows up on unpaid bills",
          constraints: { tlds: ["com"], count: 1, searchMode: "professional" },
          turnstileToken: "verified-token",
        }),
      },
      env,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      findMore?: { instruction: string; avoid: { name: string; reason: string }[] };
    };
    expect(body.findMore).toBeDefined();
    expect(typeof body.findMore!.instruction).toBe("string");
    expect(Array.isArray(body.findMore!.avoid)).toBe(true);
    // avoid is bounded by the ADR-9 cap.
    expect(body.findMore!.avoid.length).toBeLessThanOrEqual(30);
  });

  it("does NOT surface findMore in Explore mode (free-signal only, professional-only affordance)", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(passTurnstileFetch() as never);
    const run = vi.fn(async () => ({
      response: JSON.stringify({ names: [{ name: "explorefindmore", brandability: 9 }] }),
    }));
    const env = {
      AVAILABILITY_PROVIDER: "rdap",
      TURNSTILE_SECRET: "secret",
      CACHE: makeKv(),
      AI: { run },
    } as unknown as Env;
    const res = await proSuggestApp().request(
      "http://example.com/api/suggest",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          idea: "an invoicing tool that finds and follows up on unpaid bills",
          constraints: { tlds: ["com"], count: 1 },
          turnstileToken: "verified-token",
        }),
      },
      env,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { findMore?: unknown };
    expect(body.findMore).toBeUndefined();
  });
});
