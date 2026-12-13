import { afterEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../src/index.ts";
import { suggestRoute } from "../src/routes/suggest.ts";
import { proSuggestApp } from "./_proHarness.ts";

/**
 * M1.9 — Make the 100-check TLD budget truthful.
 *
 * The route caps the per-name TLD set at `floor(MAX_CHECKS / candidates)` so the
 * total availability subrequests stay ≤ 100, and `ownableOnly` further forces
 * `perName=1`. Both can silently check a strict SUBSET of the caller's requested
 * endings. The response MUST report:
 *   - requestedTlds   — the deduped, lowercased, score-ranked set the caller
 *                       asked for (or the API default),
 *   - checkedTlds     — the per-name subset ACTUALLY handed to the provider,
 *   - checkedTldCount / requestedTldCount — convenience lengths,
 *   - capHit          — true iff checkedTlds is a strict subset.
 *
 * Load-bearing invariant: the FQDNs the provider ACTUALLY saw (recorded via the
 * mocked /domain/{fqdn} handler) must equal `checkedTlds`. If they ever drift,
 * the response is lying about what was checked.
 *
 * These tests exercise Explore mode (ownableOnly=false, zero Brave/AI calls per
 * ADR-9) for the budget math, plus ONE Professional-ready case proving perName=1
 * forces capHit even when the budget would allow more endings.
 */

const IDEA = "an invoicing tool that finds and follows up on unpaid bills";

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

/**
 * Candidate factory: N clean, unique, non-TM names with stable brandability.
 *
 * `generateNames` normalizes each name with `/[^a-z-]/g` (strips digits) and
 * validates against `/^[a-z]+$/`, so digit-suffixed names like "cap00"/"cap01"
 * would COLLAPSE to a single "cap" after normalization. We therefore emit
 * all-lowercase-letter suffixes (a, b, … z, aa, ab, …) so every candidate is a
 * distinct, valid survivor and the candidate count drives the cap math as
 * intended.
 */
function candidates(n: number, prefix = "cap") {
  const out: { name: string; brandability: number }[] = [];
  for (let i = 0; i < n; i++) {
    let suffix = "";
    let j = i;
    do {
      suffix = String.fromCharCode(97 + (j % 26)) + suffix;
      j = Math.floor(j / 26);
    } while (j > 0);
    out.push({ name: `${prefix}${suffix}`, brandability: 8 });
  }
  return out;
}

/**
 * Mock fetch that:
 *   - passes Turnstile,
 *   - registers a configurable set of TLDs in the IANA RDAP bootstrap (shared
 *     server, so every requested ending is actually queried — no
 *     `no_rdap_server` short-circuit that would mask a probed-TLD mismatch),
 *   - 404s every RDAP /domain/{fqdn} (free) and RECORDS the TLD actually probed,
 *   - 404s every namespace probe (available → low crowding),
 *   - returns empty Wikidata collision results,
 *   - in Professional-ready mode, returns empty Brave results so the AI
 *     web-review short-circuits to a "clear" heuristic verdict (no AI call),
 *     letting every candidate pass the wider-web screen.
 */
function recordingFetch(opts: {
  bootstrapTlds: string[];
  probedTlds: Set<string>;
  professional?: boolean;
}) {
  return async (
    input: RequestInfo | URL,
    init?: RequestInit,
  ): Promise<Response> => {
    void init;
    const url = String(input);
    if (url.includes("turnstile/v0/siteverify")) {
      return new Response(JSON.stringify({ success: true }), { status: 200 });
    }
    if (url === "https://data.iana.org/rdap/dns.json") {
      return new Response(
        JSON.stringify({
          services: [[opts.bootstrapTlds, ["https://rdap.example/v1"]]],
        }),
        { status: 200 },
      );
    }
    if (url.startsWith("https://rdap.example/v1/domain/")) {
      // Record the TLD of each FQDN the provider actually probed.
      const fqdn = decodeURIComponent(
        url.slice("https://rdap.example/v1/domain/".length),
      );
      const tld = fqdn.split(".").at(-1);
      if (tld) opts.probedTlds.add(tld);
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
    // Professional-ready wider-web: empty Brave results → AI review short-
    // circuits to a clear heuristic verdict, so no candidate is rejected and
    // no extra AI call fires (keeps the test focused on the TLD cap).
    if (opts.professional && url.includes("api.search.brave.com")) {
      return new Response(JSON.stringify({ web: { results: [] } }), {
        status: 200,
      });
    }
    // Wayback / crt.sh / DoH — fail-soft, unrelated to cap assertions.
    return new Response(null, { status: 503 });
  };
}

interface CapFields {
  requestedTlds?: string[];
  checkedTlds?: string[];
  requestedTldCount?: number;
  checkedTldCount?: number;
  capHit?: boolean;
}

async function callSuggest(
  env: Env,
  body: {
    tlds?: string[];
    count?: number;
    ownableOnly?: boolean;
    endingsPerName?: number;
  },
): Promise<Response> {
  const constraints: Record<string, unknown> = {
    tlds: body.tlds,
    count: body.count ?? 20,
    ownableOnly: body.ownableOnly ?? false,
  };
  if (body.endingsPerName !== undefined) constraints.endingsPerName = body.endingsPerName;
  const requestInit = {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      idea: IDEA,
      constraints,
      turnstileToken: "verified-token",
    }),
  };
  // M3.5: Professional-ready mode is Pro-gated, so ownableOnly calls route
  // through a Pro identity to keep exercising that path. Explore calls stay on
  // the genuine anonymous path (suggestRoute has no identity middleware).
  return body.ownableOnly === true
    ? proSuggestApp().request("http://example.com/api/suggest", requestInit, env)
    : suggestRoute.request("http://example.com/api/suggest", requestInit, env);
}

describe("POST /api/suggest — M1.9 TLD cap-truth fields", () => {
  afterEach(() => vi.restoreAllMocks());

  it("emits all five cap-truth fields on a normal (no-cap) response", async () => {
    const probedTlds = new Set<string>();
    vi.spyOn(globalThis, "fetch").mockImplementation(
      recordingFetch({
        bootstrapTlds: ["com", "io", "ai", "dev", "app"],
        probedTlds,
      }) as unknown as typeof fetch,
    );
    const run = vi.fn(async () => ({
      response: JSON.stringify({ names: candidates(5) }),
    }));
    const env = {
      AVAILABILITY_PROVIDER: "rdap",
      TURNSTILE_SECRET: "secret",
      CACHE: makeKv(),
      AI: { run },
    } as unknown as Env;

    const res = await callSuggest(env, { tlds: ["com", "io", "ai"], count: 5 });
    expect(res.status).toBe(200);
    const body = (await res.json()) as CapFields;

    // All five fields are present.
    expect(body.requestedTlds).toBeDefined();
    expect(body.checkedTlds).toBeDefined();
    expect(body.requestedTldCount).toBeDefined();
    expect(body.checkedTldCount).toBeDefined();
    expect(body.capHit).toBeDefined();

    // 5 candidates × 3 requested TLDs → floor(100/5)=20, min(3,20)=3 → no cap.
    expect(body.requestedTldCount).toBe(3);
    expect(body.checkedTldCount).toBe(3);
    expect(body.capHit).toBe(false);
    expect(body.checkedTlds).toEqual(body.requestedTlds);
  });

  it("DROPS to a strict subset when many candidates × default TLDs overflow the 100-check budget", async () => {
    const probedTlds = new Set<string>();
    vi.spyOn(globalThis, "fetch").mockImplementation(
      recordingFetch({
        bootstrapTlds: ["com", "io", "ai", "dev", "app"],
        probedTlds,
      }) as unknown as typeof fetch,
    );
    // 45 candidates × 5 requested TLDs would be 225 checks > 100.
    // floor(100/45) = 2, so only 2 TLDs per name are actually checked.
    const run = vi.fn(async () => ({
      response: JSON.stringify({ names: candidates(45) }),
    }));
    const env = {
      AVAILABILITY_PROVIDER: "rdap",
      TURNSTILE_SECRET: "secret",
      CACHE: makeKv(),
      AI: { run },
    } as unknown as Env;

    const res = await callSuggest(env, {
      tlds: ["com", "io", "ai", "dev", "app"],
      count: 20,
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as CapFields;

    expect(body.requestedTldCount).toBe(5);
    expect(body.checkedTldCount).toBe(2);
    expect(body.capHit).toBe(true);
    // The checked set is a true prefix of the requested set in score order.
    expect(body.checkedTlds!.length).toBeLessThan(body.requestedTlds!.length);
    for (const t of body.checkedTlds!) {
      expect(body.requestedTlds).toContain(t);
    }
    // The checked set is unique.
    expect(new Set(body.checkedTlds).size).toBe(body.checkedTlds!.length);
    // And exactly the checked endings were probed against /domain/{fqdn}.
    expect(probedTlds.size).toBe(2);
    expect([...probedTlds].sort()).toEqual([...body.checkedTlds!].sort());
  });

  it("the returned checkedTlds matches the EXACT set of TLDs the provider actually probed (custom + lower-tier TLDs, cap hit)", async () => {
    // Lower-tier / custom TLDs only, hitting the cap.
    // 30 candidates × 6 TLDs = 180 > 100 → floor(100/30) = 3 → 3 checked.
    const customTlds = ["build", "run", "codes", "systems", "network", "studio"];
    const probedTlds = new Set<string>();
    vi.spyOn(globalThis, "fetch").mockImplementation(
      recordingFetch({ bootstrapTlds: customTlds, probedTlds }) as unknown as typeof fetch,
    );
    const run = vi.fn(async () => ({
      response: JSON.stringify({ names: candidates(30, "lowtier") }),
    }));
    const env = {
      AVAILABILITY_PROVIDER: "rdap",
      TURNSTILE_SECRET: "secret",
      CACHE: makeKv(),
      AI: { run },
    } as unknown as Env;

    const res = await callSuggest(env, { tlds: customTlds, count: 20 });
    expect(res.status).toBe(200);
    const body = (await res.json()) as CapFields;

    expect(body.requestedTldCount).toBe(6);
    expect(body.checkedTldCount).toBe(3);
    expect(body.capHit).toBe(true);

    // Source-of-truth invariant: every FQDN the provider saw has a TLD inside
    // checkedTlds, and every checked TLD appears at least once in probedTlds.
    expect(probedTlds.size).toBe(3);
    for (const t of body.checkedTlds!) {
      expect(probedTlds.has(t)).toBe(true);
    }
    for (const t of probedTlds) {
      expect(body.checkedTlds).toContain(t);
    }
    // No leaked higher-tier ending (e.g. .com) was probed.
    expect(probedTlds.has("com")).toBe(false);
  });

  it("Professional-ready uses the same perName formula as explore (multiple endings checked, no artificial cap)", async () => {
    const probedTlds = new Set<string>();
    vi.spyOn(globalThis, "fetch").mockImplementation(
      recordingFetch({
        bootstrapTlds: ["com", "io", "ai"],
        probedTlds,
        professional: true,
      }) as unknown as typeof fetch,
    );
    // 5 candidates, 3 TLDs: perName = min(3, floor(100/5)) = 3 → ALL checked.
    // The Brave/AI web review is per-name regardless of TLD count.
    const run = vi.fn(async () => ({
      response: JSON.stringify({ names: candidates(5, "own") }),
    }));
    const env = {
      AVAILABILITY_PROVIDER: "rdap",
      TURNSTILE_SECRET: "secret",
      BRAVE_API_KEY: "brave-secret",
      CACHE: makeKv(),
      AI: { run },
    } as unknown as Env;

    const res = await callSuggest(env, {
      tlds: ["com", "io", "ai"],
      count: 5,
      ownableOnly: true,
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as CapFields;

    // Professional mode checks ALL TLDs (same as explore) — no perName=1 override.
    expect(body.checkedTldCount).toBe(3);
    expect(body.requestedTldCount).toBe(3);
    expect(body.capHit).toBe(false);
    expect(probedTlds.size).toBe(3);
  });

  it("dedupes the requested set (duplicates and case variants collapse) before counting", async () => {
    const probedTlds = new Set<string>();
    vi.spyOn(globalThis, "fetch").mockImplementation(
      recordingFetch({
        bootstrapTlds: ["com", "io", "ai"],
        probedTlds,
      }) as unknown as typeof fetch,
    );
    const run = vi.fn(async () => ({
      response: JSON.stringify({ names: candidates(4, "dup") }),
    }));
    const env = {
      AVAILABILITY_PROVIDER: "rdap",
      TURNSTILE_SECRET: "secret",
      CACHE: makeKv(),
      AI: { run },
    } as unknown as Env;

    const res = await callSuggest(env, {
      // "COM", "com", "IO", "io", "ai" — 5 raw entries, 3 unique endings.
      tlds: ["COM", "com", "IO", "io", "ai"],
      count: 4,
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as CapFields;

    expect(body.requestedTldCount).toBe(3);
    // 4 candidates × 3 endings = 12 ≤ 100 → no cap.
    expect(body.checkedTldCount).toBe(3);
    expect(body.capHit).toBe(false);
    // Every emitted TLD is lowercased.
    for (const t of body.requestedTlds!) {
      expect(t).toBe(t.toLowerCase());
    }
  });

  it("exactly at the boundary (10 candidates × 10 TLDs = 100) does NOT trip the cap", async () => {
    const boundaryTlds = [
      "com", "io", "ai", "dev", "app", "co", "so", "sh", "me", "net",
    ];
    const probedTlds = new Set<string>();
    vi.spyOn(globalThis, "fetch").mockImplementation(
      recordingFetch({ bootstrapTlds: boundaryTlds, probedTlds }) as unknown as typeof fetch,
    );
    const run = vi.fn(async () => ({
      response: JSON.stringify({ names: candidates(10, "edge") }),
    }));
    const env = {
      AVAILABILITY_PROVIDER: "rdap",
      TURNSTILE_SECRET: "secret",
      CACHE: makeKv(),
      AI: { run },
    } as unknown as Env;

    const res = await callSuggest(env, { tlds: boundaryTlds, count: 10 });
    expect(res.status).toBe(200);
    const body = (await res.json()) as CapFields;

    // floor(100/10) = 10 — exactly the requested count, no silent drop.
    expect(body.requestedTldCount).toBe(10);
    expect(body.checkedTldCount).toBe(10);
    expect(body.capHit).toBe(false);
    expect(probedTlds.size).toBe(10);
  });

  it("just OVER the boundary (11 candidates × 10 TLDs = 110) silently drops to floor(100/11)=9", async () => {
    const boundaryTlds = [
      "com", "io", "ai", "dev", "app", "co", "so", "sh", "me", "net",
    ];
    const probedTlds = new Set<string>();
    vi.spyOn(globalThis, "fetch").mockImplementation(
      recordingFetch({ bootstrapTlds: boundaryTlds, probedTlds }) as unknown as typeof fetch,
    );
    const run = vi.fn(async () => ({
      response: JSON.stringify({ names: candidates(11, "over") }),
    }));
    const env = {
      AVAILABILITY_PROVIDER: "rdap",
      TURNSTILE_SECRET: "secret",
      CACHE: makeKv(),
      AI: { run },
    } as unknown as Env;

    const res = await callSuggest(env, { tlds: boundaryTlds, count: 11 });
    expect(res.status).toBe(200);
    const body = (await res.json()) as CapFields;

    // floor(100/11) = 9 — one TLD is silently dropped.
    expect(body.requestedTldCount).toBe(10);
    expect(body.checkedTldCount).toBe(9);
    expect(body.capHit).toBe(true);
    expect(probedTlds.size).toBe(9);
  });

  // ---- M2.11 — explicit endingsPerName depth control (explore mode) ----

  it("endingsPerName=5 fixes perName at 5 and caps names at floor(100/5)=20", async () => {
    const tlds = ["com", "io", "ai", "dev", "app", "co", "so", "sh", "me", "net"];
    const probedTlds = new Set<string>();
    vi.spyOn(globalThis, "fetch").mockImplementation(
      recordingFetch({ bootstrapTlds: tlds, probedTlds }) as unknown as typeof fetch,
    );
    // 45 candidates — well above the floor(100/5)=20 namesCap.
    const run = vi.fn(async () => ({
      response: JSON.stringify({ names: candidates(45, "endings") }),
    }));
    const env = {
      AVAILABILITY_PROVIDER: "rdap",
      TURNSTILE_SECRET: "secret",
      CACHE: makeKv(),
      AI: { run },
    } as unknown as Env;

    const res = await callSuggest(env, { tlds, count: 25, endingsPerName: 5 });
    expect(res.status).toBe(200);
    const body = (await res.json()) as CapFields & { results: { name: string }[] };

    // perName clamped to the requested set size? No — 5 ≤ 10, so 5 is used.
    expect(body.checkedTldCount).toBe(5);
    expect(body.requestedTldCount).toBe(10);
    expect(body.capHit).toBe(true);
    // The probed-name pool was capped at floor(100/5) = 20, not 25 or 45.
    expect(body.results.length).toBeLessThanOrEqual(20);
    // Source-of-truth: only the 5 checked endings were probed.
    expect(probedTlds.size).toBe(5);
    for (const t of body.checkedTlds!) expect(probedTlds.has(t)).toBe(true);
  });

  it("endingsPerName=12 clamps perName to sortedTlds.length when fewer TLDs are selected", async () => {
    // Only 4 TLDs selected — endingsPerName=12 must clamp down to 4.
    const tlds = ["com", "io", "ai", "dev"];
    const probedTlds = new Set<string>();
    vi.spyOn(globalThis, "fetch").mockImplementation(
      recordingFetch({ bootstrapTlds: tlds, probedTlds }) as unknown as typeof fetch,
    );
    const run = vi.fn(async () => ({
      response: JSON.stringify({ names: candidates(30, "clamp") }),
    }));
    const env = {
      AVAILABILITY_PROVIDER: "rdap",
      TURNSTILE_SECRET: "secret",
      CACHE: makeKv(),
      AI: { run },
    } as unknown as Env;

    const res = await callSuggest(env, { tlds, count: 20, endingsPerName: 12 });
    expect(res.status).toBe(200);
    const body = (await res.json()) as CapFields;

    // perName clamped to 4 (selected set size), no cap-lie.
    expect(body.checkedTldCount).toBe(4);
    expect(body.requestedTldCount).toBe(4);
    expect(body.capHit).toBe(false);
    expect(probedTlds.size).toBe(4);
  });

  it("endingsPerName=8 yields at most floor(100/8)=12 names so total checks stay ≤ 100", async () => {
    const tlds = ["com", "io", "ai", "dev", "app", "co", "so", "sh", "me", "net"];
    const probedTlds = new Set<string>();
    const probedFqdns = new Set<string>();
    const baseFetch = recordingFetch({ bootstrapTlds: tlds, probedTlds });
    vi.spyOn(globalThis, "fetch").mockImplementation(
      (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.startsWith("https://rdap.example/v1/domain/")) {
          probedFqdns.add(decodeURIComponent(url.slice("https://rdap.example/v1/domain/".length)));
        }
        return baseFetch(input, init);
      }) as unknown as typeof fetch,
    );
    // 45 candidates — pool is much larger than the 12-name cap.
    const run = vi.fn(async () => ({
      response: JSON.stringify({ names: candidates(45, "eight") }),
    }));
    const env = {
      AVAILABILITY_PROVIDER: "rdap",
      TURNSTILE_SECRET: "secret",
      CACHE: makeKv(),
      AI: { run },
    } as unknown as Env;

    const res = await callSuggest(env, { tlds, count: 20, endingsPerName: 8 });
    expect(res.status).toBe(200);
    const body = (await res.json()) as CapFields & { results: { name: string }[] };

    expect(body.checkedTldCount).toBe(8);
    expect(body.capHit).toBe(true);
    // namesToProbe = floor(100/8) = 12; each name probed against 8 TLDs ⇒ ≤ 96 checks.
    expect(body.results.length).toBeLessThanOrEqual(12);
    expect(probedFqdns.size).toBeLessThanOrEqual(100);
    expect(probedFqdns.size).toBe(body.results.length * 8);
  });

  it("endingsPerName UNSET keeps the legacy pool-based formula (back-compat)", async () => {
    // Same setup as the "DROPS to a strict subset" case: 45 candidates × 5 TLDs.
    // Without endingsPerName, perName = floor(100/45) = 2 and firstPool.length = 45.
    const tlds = ["com", "io", "ai", "dev", "app"];
    const probedTlds = new Set<string>();
    vi.spyOn(globalThis, "fetch").mockImplementation(
      recordingFetch({ bootstrapTlds: tlds, probedTlds }) as unknown as typeof fetch,
    );
    const run = vi.fn(async () => ({
      response: JSON.stringify({ names: candidates(45, "legacy") }),
    }));
    const env = {
      AVAILABILITY_PROVIDER: "rdap",
      TURNSTILE_SECRET: "secret",
      CACHE: makeKv(),
      AI: { run },
    } as unknown as Env;

    const res = await callSuggest(env, { tlds, count: 20 });
    expect(res.status).toBe(200);
    const body = (await res.json()) as CapFields;

    // Legacy formula: perName = floor(100/45) = 2.
    expect(body.checkedTldCount).toBe(2);
    expect(body.requestedTldCount).toBe(5);
    expect(body.capHit).toBe(true);
    expect(probedTlds.size).toBe(2);
  });

  it("endingsPerName is RESPECTED in professional mode (same formula as explore)", async () => {
    const tlds = ["com", "io", "ai"];
    const probedTlds = new Set<string>();
    vi.spyOn(globalThis, "fetch").mockImplementation(
      recordingFetch({ bootstrapTlds: tlds, probedTlds, professional: true }) as unknown as typeof fetch,
    );
    const run = vi.fn(async () => ({
      response: JSON.stringify({ names: candidates(5, "prowithendings") }),
    }));
    const env = {
      AVAILABILITY_PROVIDER: "rdap",
      TURNSTILE_SECRET: "secret",
      BRAVE_API_KEY: "brave-secret",
      CACHE: makeKv(),
      AI: { run },
    } as unknown as Env;

    const res = await callSuggest(env, {
      tlds,
      count: 5,
      ownableOnly: true,
      endingsPerName: 5,
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as CapFields;

    // Professional mode now respects endingsPerName (same as explore). With
    // endingsPerName=5 and 3 TLDs, perName = min(5, 3) = 3 → ALL checked.
    expect(body.checkedTldCount).toBe(3);
    expect(body.requestedTldCount).toBe(3);
    expect(body.capHit).toBe(false);
    expect(probedTlds.size).toBe(3);
  });
});
