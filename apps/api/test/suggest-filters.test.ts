import { afterEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../src/index.ts";
import { suggestRoute } from "../src/routes/suggest.ts";

/**
 * Route-level integration for the PHASE 2 filters/signals (M1.4 items 1–4):
 *   - toxic substring hard filter + KV daily metric
 *   - TM heuristic wordlist wired into scoreName (tm slice, advisory — NOT a hard drop)
 *   - advisory signals present on every survivor
 *   - crossLanguageCollision surfaced when the model returns it, absent otherwise
 *
 * Explore mode (ownableOnly=false): ZERO Brave / AI web-review calls (ADR-9).
 */
function recordingKv() {
  const values = new Map<string, string>();
  const puts: Array<{
    key: string;
    value: string;
    options: { expirationTtl?: number } | undefined;
  }> = [];
  const kv = {
    get: vi.fn(async (key: string, type?: string) => {
      const value = values.get(key) ?? null;
      return type === "json" && value !== null ? JSON.parse(value) : value;
    }),
    put: vi.fn(async (key: string, value: string, options?: { expirationTtl?: number }) => {
      values.set(key, value);
      puts.push({ key, value, options });
    }),
  } as unknown as KVNamespace;
  return { kv, puts };
}

function mockFetch() {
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
    // Enrichment fail-soft -> crowding "unknown" (never penalized).
    return new Response(null, { status: 503 });
  });
}

interface ResultRow {
  name: string;
  score: number;
  scoreBreakdown: Record<string, number>;
  signals?: { radioAmbiguity: string; typoRisk: string };
  crossLanguageCollision?: string;
  rationale?: string;
}

describe("POST /api/suggest — PHASE 2 filters + advisory signals (Explore mode)", () => {
  afterEach(() => vi.restoreAllMocks());

  it("drops toxic candidates, writes the daily KV metric, wires TM into the score, and surfaces advisory signals", async () => {
    mockFetch();
    const run = vi.fn(async () => ({
      response: JSON.stringify({
        names: [
          // DROPPED by the hard filter (contains "shit").
          { name: "shitlist", brandability: 9 },
          // TM heuristic exact match -> tm slice = 0 (advisory, NOT a hard drop).
          { name: "google", brandability: 8 },
          // Clean, with a crossLanguageCollision flag from the model.
          { name: "neatcare", brandability: 9, crossLanguageCollision: "possible", rationale: "A tidy, caring name for routines that stay manageable." },
          // Clean, no crossLanguageCollision field (older contract shape).
          { name: "lyra", brandability: 8 },
        ],
      }),
    }));
    const { kv, puts } = recordingKv();
    const env = {
      AVAILABILITY_PROVIDER: "rdap",
      TURNSTILE_SECRET: "secret",
      CACHE: kv,
      AI: { run },
    } as unknown as Env;

    const response = await suggestRoute.request(
      "http://example.com/api/suggest",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          idea: "a minimal habit tracker for independent builders",
          constraints: { tlds: ["com"], count: 10, ownableOnly: false },
          turnstileToken: "verified-token",
        }),
      },
      env,
    );

    expect(response.status).toBe(200);
    const body = (await response.json()) as { results: ResultRow[] };

    // Flush the fire-and-forget KV counter bump (observability, not awaited by
    // the route) before asserting on the recorded puts.
    await new Promise((r) => setTimeout(r, 10));

    const names = body.results.map((r) => r.name);

    // (item 1) toxic candidate is dropped before scoring/availability.
    expect(names).not.toContain("shitlist");
    expect(names).toEqual(expect.arrayContaining(["google", "neatcare", "lyra"]));

    // (item 1) the daily filtered counter was incremented in the CACHE KV.
    const metricPut = puts.find((p) => p.key.startsWith("metrics:filtered:"));
    expect(metricPut, "expected a metrics:filtered:{date} KV write").toBeDefined();
    expect(metricPut!.key).toMatch(/^metrics:filtered:\d{4}-\d{2}-\d{2}$/);
    expect(Number(metricPut!.value)).toBeGreaterThanOrEqual(1);
    expect(metricPut!.options?.expirationTtl).toBeGreaterThan(0);

    // (item 2) TM heuristic is WIRED into scoreName: a known mark gets tm=0
    // while a clean name keeps tm=10. The base-score split stays 35/25/20/10/10.
    const google = body.results.find((r) => r.name === "google")!;
    const neatcare = body.results.find((r) => r.name === "neatcare")!;
    expect(google.scoreBreakdown.tm).toBe(0);
    expect(neatcare.scoreBreakdown.tm).toBe(10);
    expect(neatcare.scoreBreakdown).toMatchObject({
      brandability: expect.any(Number),
      length: expect.any(Number),
      pronounceability: expect.any(Number),
      clean: expect.any(Number),
      tm: 10,
    });

    // (item 3) advisory signals are present on EVERY survivor (never feed the
    // base score — they are a separate badge).
    for (const row of body.results) {
      expect(row.signals).toBeDefined();
      expect(["none", "low", "high"]).toContain(row.signals!.radioAmbiguity);
      expect(["none", "low", "high"]).toContain(row.signals!.typoRisk);
    }

    // (item 4) crossLanguageCollision is surfaced when the model returned it,
    // and absent when it did not (route maps absence -> no field).
    expect(neatcare.crossLanguageCollision).toBe("possible");
    expect(neatcare.rationale).toBe("A tidy, caring name for routines that stay manageable.");
    expect(body.results.find((r) => r.name === "lyra")!.crossLanguageCollision).toBeUndefined();
  });

  it("fails closed with NO_NAMES when every generated candidate is toxic", async () => {
    mockFetch();
    const run = vi.fn(async () => ({
      response: JSON.stringify({
        names: [
          { name: "shitlist", brandability: 9 },
          { name: "foobarporn", brandability: 7 },
        ],
      }),
    }));
    const { kv } = recordingKv();
    const env = {
      AVAILABILITY_PROVIDER: "rdap",
      TURNSTILE_SECRET: "secret",
      CACHE: kv,
      AI: { run },
    } as unknown as Env;

    const response = await suggestRoute.request(
      "http://example.com/api/suggest",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          idea: "a minimal habit tracker for independent builders",
          constraints: { tlds: ["com"], count: 5, ownableOnly: false },
          turnstileToken: "verified-token",
        }),
      },
      env,
    );

    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({
      error: { code: "NO_NAMES", message: "all generated candidates were filtered out" },
    });
  });
});
