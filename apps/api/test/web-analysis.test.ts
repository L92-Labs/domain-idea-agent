import type { WebResult } from "@domain-idea-agent/schemas";
import type { Ai } from "@cloudflare/workers-types";
import { describe, expect, it, vi } from "vitest";
import {
  analyzeWebFootprint,
  braveSearch,
  webResultMatchesName,
} from "../src/core/enrich/web.ts";
import { reviewWebSearchWithAi } from "../src/core/enrich/web-analysis.ts";

function result(title: string, url: string): WebResult {
  return { title, url, description: "" };
}

describe("web footprint analysis", () => {
  it("searches coined names exactly without Brave spell correction", async () => {
    const fetcher = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) =>
      new Response(
        JSON.stringify({
          query: { original: '"freightsave"', spellcheck_off: true },
          web: {
            results: [
              {
                title: "Freight Save — Domestic Courier Services in Australia",
                url: "https://freightsave.com.au/our-services/",
                description: "Freight Save provides courier and freight services.",
              },
            ],
          },
        }),
        { status: 200 },
      ),
    );

    const web = await braveSearch("freightsave", "token", fetcher as typeof fetch);
    const requestedUrl = new URL(String(fetcher.mock.calls[0]?.[0]));

    expect(requestedUrl.searchParams.get("q")).toBe('"freightsave"');
    expect(requestedUrl.searchParams.get("spellcheck")).toBe("false");
    expect(web?.analysis).toMatchObject({ level: "moderate", exactMatchCount: 1 });
  });

  it("rejects evidence when Brave reports that it altered the candidate query", async () => {
    const fetcher = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) =>
      new Response(
        JSON.stringify({
          query: { original: '"freightsave"', altered: "FreightWaves" },
          web: {
            results: [
              {
                title: "FreightWaves",
                url: "https://freightwaves.com",
                description: "Supply-chain news.",
              },
            ],
          },
        }),
        { status: 200 },
      ),
    );

    await expect(braveSearch("freightsave", "token", fetcher as typeof fetch)).resolves.toBeNull();
  });

  it("recognizes direct matches in titles, hosts, and leading paths", () => {
    expect(
      webResultMatchesName(
        "chartnote",
        result("Chartnote — clinical notes", "https://example.com/products/chartnote"),
      ),
    ).toBe(true);
    expect(
      webResultMatchesName(
        "chartnote",
        result("Clinical documentation", "https://chartnote.com"),
      ),
    ).toBe(true);
    expect(
      webResultMatchesName(
        "chartnote",
        result("Open-source projects", "https://github.com/chartnote"),
      ),
    ).toBe(true);
  });

  it("does not treat incidental description or partial-title text as a direct match", () => {
    expect(
      webResultMatchesName(
        "note",
        {
          title: "Noteworthy products",
          url: "https://example.com/products",
          description: "A note appears only in this description.",
        },
      ),
    ).toBe(false);
  });

  it("classifies overlap without changing the base name score", () => {
    expect(analyzeWebFootprint("chartnote", [])).toEqual({
      level: "clear",
      exactMatchCount: 0,
      distinctHostCount: 0,
    });

    expect(
      analyzeWebFootprint("chartnote", [
        result("Medical chart templates", "https://example.com/charts"),
      ]).level,
    ).toBe("light");

    expect(
      analyzeWebFootprint("chartnote", [
        result("Chartnote", "https://chartnote.com"),
      ]).level,
    ).toBe("moderate");

    expect(
      analyzeWebFootprint("chartnote", [
        result("Chartnote", "https://chartnote.com"),
        result("Chartnote on GitHub", "https://github.com/chartnote"),
      ]).level,
    ).toBe("strong");
  });

  it("uses AI to distinguish direct, related, and incidental results", async () => {
    const ai = {
      run: vi.fn().mockResolvedValue({
        response: JSON.stringify({
          level: "moderate",
          summary: "One established product uses this exact name; the other result is only loosely related.",
          findings: ["The .com result presents Chartnote as a product name."],
          assessments: [
            { index: 1, relevance: "direct", reason: "The title and host use Chartnote as a product." },
            { index: 2, relevance: "related", reason: "This discusses chart notes as a category." },
          ],
        }),
      }),
    } as unknown as Ai;
    const results = [
      result("Chartnote", "https://chartnote.com"),
      result("Better chart notes", "https://example.com/chart-notes"),
    ];
    const reviewed = await reviewWebSearchWithAi(
      ai,
      "test-model",
      "chartnote",
      {
        resultCount: results.length,
        results,
        analysis: analyzeWebFootprint("chartnote", results),
      },
    );

    expect(reviewed.analysis).toMatchObject({
      level: "moderate",
      exactMatchCount: 1,
      source: "ai",
    });
    expect(reviewed.results.map((item) => item.relevance)).toEqual(["direct", "related"]);
  });

  it("does not let AI downgrade a deterministic hostname identity match", async () => {
    const ai = {
      run: vi.fn().mockResolvedValue({
        response: JSON.stringify({
          level: "clear",
          summary: "The result appears unrelated.",
          findings: [],
          assessments: [
            { index: 1, relevance: "incidental", reason: "The model overlooked the exact host." },
          ],
        }),
      }),
    } as unknown as Ai;
    const exact = {
      ...result("Freight Save", "https://freightsave.com.au"),
      nameMatch: true,
    };

    const reviewed = await reviewWebSearchWithAi(
      ai,
      "test-model",
      "freightsave",
      {
        resultCount: 1,
        results: [exact],
        analysis: analyzeWebFootprint("freightsave", [exact]),
      },
    );

    expect(reviewed.results[0]).toMatchObject({ nameMatch: true, relevance: "direct" });
    expect(reviewed.analysis).toMatchObject({ level: "moderate", exactMatchCount: 1 });
  });

  it("lets AI clear an exact title mention when the word is generic, not an identity", async () => {
    const ai = {
      run: vi.fn().mockResolvedValue({
        response: JSON.stringify({
          level: "clear",
          summary: "Auditship appears only as a generic accounting training term.",
          findings: ["No result uses Auditship as a company, product, organization, or handle."],
          assessments: [
            {
              index: 1,
              relevance: "incidental",
              reason: "The Reddit title uses auditship as a generic professional term.",
            },
          ],
        }),
      }),
    } as unknown as Ai;
    const genericTitle = {
      ...result(
        "What is the difference between articleship and auditship?",
        "https://reddit.com/r/CharteredAccountants/comments/example",
      ),
      nameMatch: true,
    };

    const reviewed = await reviewWebSearchWithAi(
      ai,
      "test-model",
      "auditship",
      {
        resultCount: 1,
        results: [genericTitle],
        analysis: analyzeWebFootprint("auditship", [genericTitle]),
      },
    );

    expect(reviewed.results[0]).toMatchObject({ nameMatch: false, relevance: "incidental" });
    expect(reviewed.analysis).toMatchObject({ level: "clear", exactMatchCount: 0 });
  });

  it("falls back to deterministic analysis when the AI response is invalid", async () => {
    const ai = {
      run: vi.fn().mockResolvedValue({ response: "not json" }),
    } as unknown as Ai;
    const results = [result("Chartnote", "https://chartnote.com")];
    const heuristic = analyzeWebFootprint("chartnote", results);
    const reviewed = await reviewWebSearchWithAi(
      ai,
      "test-model",
      "chartnote",
      { resultCount: 1, results, analysis: heuristic },
    );

    expect(reviewed.analysis).toMatchObject({
      level: "moderate",
      source: "heuristic",
    });
  });
});
