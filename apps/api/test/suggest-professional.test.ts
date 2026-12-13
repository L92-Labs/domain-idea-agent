import { afterEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../src/index.ts";
import { proSuggestApp } from "./_proHarness.ts";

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

function professionalRequest() {
  return {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      idea: "an invoicing tool that finds and follows up on unpaid bills",
      constraints: { tlds: ["com"], count: 2, ownableOnly: true },
      turnstileToken: "verified-token",
    }),
  } satisfies RequestInit;
}

describe("POST /api/suggest professional-ready mode", () => {
  afterEach(() => vi.restoreAllMocks());

  it("fails closed when wider-web screening is not configured", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ success: true }), { status: 200 }),
    );

    const response = await proSuggestApp().request(
      "http://example.com/api/suggest",
      professionalRequest(),
      { TURNSTILE_SECRET: "secret" } as Env,
    );

    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({
      error: {
        code: "SERVICE_MISCONFIGURED",
        message: "Professional-ready web screening is not configured.",
      },
    });
  });

  it("removes web-crowded names and returns the reviewed evidence for instant expansion", async () => {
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
        return new Response(null, { status: 404 });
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
      if (
        url.includes("api.search.brave.com") &&
        new URL(url).searchParams.get("q") === '"billhunt"'
      ) {
        return new Response(
          JSON.stringify({
            web: {
              results: [
                {
                  title: "Bill Hunt",
                  url: "https://billhunt.com",
                  description: "An established personal and professional website.",
                },
                {
                  title: "Bill Hunt — digital marketing",
                  url: "https://billhunt.dev",
                  description: "A second established professional profile.",
                },
              ],
            },
          }),
          { status: 200 },
        );
      }
      if (
        url.includes("api.search.brave.com") &&
        new URL(url).searchParams.get("q") === '"billcatch"'
      ) {
        return new Response(
          JSON.stringify({
            web: {
              results: [
                {
                  title: "Ball catches for doors",
                  url: "https://hardware.example/ball-catches",
                  description: "Door hardware unrelated to the candidate name.",
                },
              ],
            },
          }),
          { status: 200 },
        );
      }
      // Domain-history sources are fail-soft and unrelated to this regression.
      return new Response(null, { status: 503 });
    });

    const run = vi.fn(async (_model: unknown, input: unknown) => {
      const messages = (input as { messages?: { content?: string }[] }).messages ?? [];
      const userMessage = messages.at(-1)?.content ?? "";

      if (userMessage.includes('Candidate name: "billhunt"')) {
        return {
          response: JSON.stringify({
            level: "strong",
            summary: "Several established professionals already use this exact name on active websites.",
            findings: ["Two distinct active sites use Bill Hunt as a professional identity."],
            assessments: [
              { index: 1, relevance: "direct", reason: "Exact personal brand and domain match." },
              { index: 2, relevance: "direct", reason: "Exact professional name on an active site." },
            ],
          }),
        };
      }
      if (userMessage.includes('Candidate name: "billcatch"')) {
        return {
          response: JSON.stringify({
            level: "clear",
            summary: "The only result is unrelated door hardware with a different spelling.",
            findings: ["No result uses Billcatch as a brand or professional identity."],
            assessments: [
              { index: 1, relevance: "incidental", reason: "Different spelling and unrelated category." },
            ],
          }),
        };
      }
      return {
        response: JSON.stringify({
          names: [
            { name: "billhunt", brandability: 9 },
            { name: "billcatch", brandability: 8 },
          ],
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
    const response = await proSuggestApp().request(
      "http://example.com/api/suggest",
      professionalRequest(),
      env,
    );

    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      results: { name: string; web?: { analysis?: { level: string; source?: string } } }[];
      webRejected: {
        name: string;
        web?: { analysis?: { level: string; exactMatchCount: number; source?: string } };
      }[];
    };
    expect(body.results).toHaveLength(1);
    expect(body.results[0]).toMatchObject({
      name: "billcatch",
      web: { analysis: { level: "clear", source: "ai" } },
    });
    expect(body.results.some((result) => result.name === "billhunt")).toBe(false);
    expect(body.webRejected).toHaveLength(1);
    expect(body.webRejected[0]).toMatchObject({
      name: "billhunt",
      web: { analysis: { level: "strong", exactMatchCount: 2, source: "ai" } },
    });
  });

  // ---- ADR-9 cost-control guarantees (M1.1) ----
  // Brave + AI web-review are a TEMPORARY BOUNDED ALLOWANCE for Professional-ready
  // mode only. Explore mode makes ZERO such calls; Professional-ready makes AT
  // MOST 30 of each, one per candidate, no retries, no fan-out.

  it("Explore mode (ownableOnly=false) makes ZERO Brave and ZERO AI web-review calls", async () => {
    const fetchUrls: string[] = [];
    const aiRunInputs: unknown[] = [];

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      fetchUrls.push(url);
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
        return new Response(null, { status: 404 });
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
      // Sentinel: if a Brave URL somehow reaches here in Explore mode, the
      // assertion below catches it. Returning 200/empty prevents a thrown error
      // from masking the real ADR-9 violation.
      if (url.includes("api.search.brave.com")) {
        return new Response(JSON.stringify({ web: { results: [] } }), { status: 200 });
      }
      return new Response(null, { status: 503 });
    });

    const run = vi.fn(async (_model: unknown, input: unknown) => {
      aiRunInputs.push(input);
      return {
        response: JSON.stringify({
          names: [
            { name: "exploreone", brandability: 8 },
            { name: "exploretwo", brandability: 7 },
          ],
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

    const response = await proSuggestApp().request(
      "http://example.com/api/suggest",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          idea: "a simple explore mode test idea",
          constraints: { tlds: ["com"], count: 2, ownableOnly: false },
          turnstileToken: "verified-token",
        }),
      },
      env,
    );

    expect(response.status).toBe(200);

    // ADR-9: ZERO Brave fetches in Explore mode.
    const braveFetches = fetchUrls.filter((u) => u.includes("api.search.brave.com"));
    expect(braveFetches).toHaveLength(0);

    // ADR-9: ZERO AI web-review calls in Explore mode. The only AI.run call is
    // name-gen (exactly one), recognized by the name-gen system/user prompt.
    const webReviewCalls = aiRunInputs.filter((input) => {
      const messages = (input as { messages?: { content?: string }[] }).messages ?? [];
      return messages.some((m) => m.content?.includes("Candidate name:"));
    });
    expect(webReviewCalls).toHaveLength(0);
    expect(aiRunInputs).toHaveLength(1);
  });

  it("Professional-ready mode never exceeds 30 Brave searches or 30 AI reviews even with >30 candidates", async () => {
    // 35 candidates that ALL pass the free-TLD + low-crowding filter. ADR-9 must
    // bound the wider-web screen to 30; the remaining 5 are surfaced as
    // web-rejected (fail-closed: unreviewed is NOT the same as cleared).
    const candidateNames = Array.from({ length: 35 }, (_, i) =>
      `cand${String.fromCharCode(97 + Math.floor(i / 26))}${String.fromCharCode(97 + (i % 26))}`,
    );

    const fetchUrls: string[] = [];
    const aiReviewees: string[] = [];

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      fetchUrls.push(url);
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
        return new Response(null, { status: 404 }); // available -> low crowding
      }
      if (url.includes("api.search.brave.com")) {
        // Exactly ONE result per candidate so the AI-review path is exercised
        // (reviewWebSearchWithAi short-circuits when results.length === 0 and
        // would not call AI.run, hiding the cap on the AI side).
        return new Response(
          JSON.stringify({
            web: {
              results: [
                {
                  title: "Unrelated page",
                  url: "https://example.com/unrelated",
                  description: "",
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
      const lastContent = messages.at(-1)?.content ?? "";
      if (lastContent.includes("Candidate name:")) {
        const match = lastContent.match(/Candidate name:\s*"([^"]+)"/);
        if (match) aiReviewees.push(match[1]!);
        return {
          response: JSON.stringify({
            level: "clear",
            summary: "The only result is unrelated and does not use this name.",
            findings: ["No result uses this name as a brand identity."],
            assessments: [
              { index: 1, relevance: "incidental", reason: "Unrelated page with no name overlap." },
            ],
          }),
        };
      }
      // name-gen
      return {
        response: JSON.stringify({
          names: candidateNames.map((name) => ({ name, brandability: 7 })),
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

    const response = await proSuggestApp().request(
      "http://example.com/api/suggest",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          idea: "an invoicing tool that finds and follows up on unpaid bills",
          constraints: { tlds: ["com"], count: 5, ownableOnly: true },
          turnstileToken: "verified-token",
        }),
      },
      env,
    );

    expect(response.status).toBe(200);

    const braveFetches = fetchUrls.filter((u) => u.includes("api.search.brave.com"));

    // ADR-9 hard cap: at most 30 of each, regardless of candidate count.
    expect(braveFetches.length).toBeLessThanOrEqual(30);
    expect(aiReviewees.length).toBeLessThanOrEqual(30);

    // The cap actually fires: with 35 cleared candidates we hit exactly 30.
    // Asserting equality proves the boundary was exercised — a trivial 0-call
    // pass would otherwise hide a regression that skips the loop entirely.
    expect(braveFetches).toHaveLength(30);
    expect(aiReviewees).toHaveLength(30);

    // One Brave search per candidate (no retries, no fan-out): every Brave query
    // is a distinct name, and no name is reviewed more than once.
    const braveQueries = braveFetches.map((u) => new URL(u).searchParams.get("q") ?? "");
    expect(new Set(braveQueries).size).toBe(30);
    expect(new Set(aiReviewees).size).toBe(30);
  });
});
