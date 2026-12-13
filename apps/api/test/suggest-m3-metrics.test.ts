import { afterEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../src/index.ts";
import { suggestRoute } from "../src/routes/suggest.ts";
import { METRIC_PREFIX } from "../src/lib/metrics.ts";

/**
 * M3.8 — the M3 additions to the suggest metric stream (apps/api/src/routes/suggest.ts).
 *
 * On top of the M1 `suggest.request` + `suggest.filtered` events, the route now
 * also emits:
 *   - `cache { surface: 'sugg', hit }` — one per request, so the cache hit rate
 *     is a one-grep tail query instead of a filter on suggest.request.
 *   - `source.unknown { searchId, availabilityUnknown, historyUnknown,
 *     nsUnknown, collisionUnknown }` — per-request aggregate of the `unknown`
 *     counts across availability + enrichment, so an operator can spot a
 *     chronic upstream failure (RDAP null, crt.sh 502, GitHub rate-limit).
 *   - The existing `suggest.request` event now carries an `outcome` tag
 *     (`success` | `empty`) for grep-able rollups.
 *
 * We exercise the route directly (suggestRoute.request) with mocked fetch + a
 * minimal KV so we can deterministically drive availability to null (unknown)
 * and history to failure.
 */

interface MetricLine {
  prefix: string;
  v: number;
  event: string;
  ts: string;
  [k: string]: unknown;
}

function captureMetrics(): { lines: MetricLine[]; restore: () => void } {
  const lines: MetricLine[] = [];
  const spy = vi.spyOn(console, "log").mockImplementation((...args) => {
    const raw = typeof args[0] === "string" ? args[0] : JSON.stringify(args[0]);
    try {
      const parsed = JSON.parse(raw) as MetricLine;
      if (parsed?.prefix === METRIC_PREFIX) lines.push(parsed);
    } catch {
      /* ignore non-metric lines */
    }
  });
  return { lines, restore: () => spy.mockRestore() };
}

function makeKv() {
  const values = new Map<string, string>();
  return {
    kv: {
      get: vi.fn(async (key: string, type?: string) => {
        const value = values.get(key) ?? null;
        return type === "json" && value !== null ? JSON.parse(value) : value;
      }),
      put: vi.fn(async (key: string, value: string) => {
        values.set(key, value);
      }),
    } as unknown as KVNamespace,
  };
}

function mockFetch(opts: { rdapStatus?: number } = {}) {
  const rdapStatus = opts.rdapStatus ?? 404;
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
      return new Response(null, { status: rdapStatus });
    }
    // All enrichment upstreams return 503 → all history probes fail → all
    // history enrichments come back unknown (the scenario we want to assert).
    return new Response(null, { status: 503 });
  });
}

describe("POST /api/suggest — M3.8 metric additions", () => {
  afterEach(() => vi.restoreAllMocks());

  it("emits cache { surface: 'sugg', hit: false } on a cache miss", async () => {
    mockFetch();
    const run = vi.fn(async () => ({
      response: JSON.stringify({ names: [{ name: "namera", brandability: 8 }] }),
    }));
    const { kv } = makeKv();
    const env = {
      AVAILABILITY_PROVIDER: "rdap",
      TURNSTILE_SECRET: "secret",
      CACHE: kv,
      AI: { run },
    } as unknown as Env;
    const cap = captureMetrics();

    await suggestRoute.request(
      "http://example.com/api/suggest",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          idea: "a naming assistant",
          constraints: { tlds: ["com"], count: 1 },
          turnstileToken: "ok",
        }),
      },
      env,
    );
    await new Promise((r) => setTimeout(r, 5));
    cap.restore();

    const cacheMisses = cap.lines.filter(
      (l) => l.event === "cache" && l.surface === "sugg" && l.hit === false,
    );
    expect(cacheMisses.length).toBe(1);
  });

  it("emits cache { surface: 'sugg', hit: true } on the second call", async () => {
    mockFetch();
    const run = vi.fn(async () => ({
      response: JSON.stringify({ names: [{ name: "namera", brandability: 8 }] }),
    }));
    const { kv } = makeKv();
    const env = {
      AVAILABILITY_PROVIDER: "rdap",
      TURNSTILE_SECRET: "secret",
      CACHE: kv,
      AI: { run },
    } as unknown as Env;

    const call = () =>
      suggestRoute.request(
        "http://example.com/api/suggest",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            idea: "a naming assistant",
            constraints: { tlds: ["com"], count: 1 },
            turnstileToken: "ok",
          }),
        },
        env,
      );

    const cap1 = captureMetrics();
    await call();
    await new Promise((r) => setTimeout(r, 5));
    cap1.restore();

    const cap2 = captureMetrics();
    await call();
    await new Promise((r) => setTimeout(r, 5));
    cap2.restore();

    const hits = cap2.lines.filter(
      (l) => l.event === "cache" && l.surface === "sugg" && l.hit === true,
    );
    expect(hits.length).toBe(1);
  });

  it("emits source.unknown with searchId on a successful request", async () => {
    mockFetch();
    const run = vi.fn(async () => ({
      response: JSON.stringify({ names: [{ name: "namera", brandability: 8 }] }),
    }));
    const { kv } = makeKv();
    const env = {
      AVAILABILITY_PROVIDER: "rdap",
      TURNSTILE_SECRET: "secret",
      CACHE: kv,
      AI: { run },
    } as unknown as Env;
    const cap = captureMetrics();

    const res = await suggestRoute.request(
      "http://example.com/api/suggest",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          idea: "a naming assistant",
          constraints: { tlds: ["com"], count: 1 },
          turnstileToken: "ok",
        }),
      },
      env,
    );
    await new Promise((r) => setTimeout(r, 5));
    cap.restore();

    expect(res.status).toBe(200);
    const body = (await res.json()) as { searchId: string };

    const unknowns = cap.lines.filter((l) => l.event === "source.unknown");
    expect(unknowns.length).toBe(1);
    expect(unknowns[0]!.searchId).toBe(body.searchId);
    // All four count fields are present (numbers >= 0).
    for (const key of [
      "availabilityUnknown",
      "historyUnknown",
      "nsUnknown",
      "collisionUnknown",
    ] as const) {
      expect(unknowns[0]![key], `${key} present`).toEqual(expect.any(Number));
      expect((unknowns[0]![key] as number) >= 0).toBe(true);
    }
  });

  it("counts availabilityUnknown when RDAP returns 500 (provider null after chain)", async () => {
    mockFetch({ rdapStatus: 500 });
    const run = vi.fn(async () => ({
      response: JSON.stringify({ names: [{ name: "namera", brandability: 8 }] }),
    }));
    const { kv } = makeKv();
    const env = {
      AVAILABILITY_PROVIDER: "rdap",
      TURNSTILE_SECRET: "secret",
      CACHE: kv,
      AI: { run },
    } as unknown as Env;
    const cap = captureMetrics();

    await suggestRoute.request(
      "http://example.com/api/suggest",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          idea: "a naming assistant",
          constraints: { tlds: ["com"], count: 1 },
          turnstileToken: "ok",
        }),
      },
      env,
    );
    await new Promise((r) => setTimeout(r, 5));
    cap.restore();

    const unknowns = cap.lines.filter((l) => l.event === "source.unknown");
    expect(unknowns.length).toBe(1);
    expect(unknowns[0]!.availabilityUnknown).toBeGreaterThanOrEqual(1);
  });

  it("adds outcome='success' to suggest.request on a normal 200", async () => {
    mockFetch();
    const run = vi.fn(async () => ({
      response: JSON.stringify({ names: [{ name: "namera", brandability: 8 }] }),
    }));
    const { kv } = makeKv();
    const env = {
      AVAILABILITY_PROVIDER: "rdap",
      TURNSTILE_SECRET: "secret",
      CACHE: kv,
      AI: { run },
    } as unknown as Env;
    const cap = captureMetrics();

    await suggestRoute.request(
      "http://example.com/api/suggest",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          idea: "a naming assistant",
          constraints: { tlds: ["com"], count: 1 },
          turnstileToken: "ok",
        }),
      },
      env,
    );
    await new Promise((r) => setTimeout(r, 5));
    cap.restore();

    const req = cap.lines.find((l) => l.event === "suggest.request");
    expect(req, "suggest.request still emitted").toBeDefined();
    expect(req!.outcome).toBe("success");
  });
});
