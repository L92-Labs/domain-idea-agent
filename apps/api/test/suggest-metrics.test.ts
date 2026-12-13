import { afterEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../src/index.ts";
import { suggestRoute } from "../src/routes/suggest.ts";
import { METRIC_PREFIX, METRIC_VERSION } from "../src/lib/metrics.ts";

/**
 * M1.10 (3): the /api/suggest route emits a structured `cloudflare-worker-metric:`
 * JSON line per request that `wrangler tail` surfaces. These tests pin the
 * shape of that line so a human's tail+p50/p95 recipe keeps working.
 *
 * The route emits two events:
 *   - `suggest.filtered` — only when the hard filter dropped candidates.
 *   - `suggest.request`  — exactly once per successful 200 response.
 *
 * We assert on the parsed JSON, not the raw string, so the tests survive
 * whitespace changes. We DO assert:
 *   - the stable prefix + version + event tag,
 *   - the cached-bit (true on the second call for the same idea/constraints),
 *   - durationMs is a non-negative integer,
 *   - searchId matches the one returned in the HTTP body,
 *   - mode + counts are present.
 */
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

interface MetricLine {
  prefix: string;
  v: number;
  event: string;
  ts: string;
  [k: string]: unknown;
}

/** Drain console.log calls into a list of parsed metric lines. */
function captureMetrics(): { lines: MetricLine[]; restore: () => void } {
  const lines: MetricLine[] = [];
  const spy = vi.spyOn(console, "log").mockImplementation((...args) => {
    const raw = typeof args[0] === "string" ? args[0] : JSON.stringify(args[0]);
    try {
      const parsed = JSON.parse(raw) as MetricLine;
      if (parsed?.prefix === METRIC_PREFIX) lines.push(parsed);
    } catch {
      // ignore non-metric lines (e.g. error logs)
    }
  });
  return { lines, restore: () => spy.mockRestore() };
}

describe("POST /api/suggest — M1.10 (3) structured metrics", () => {
  afterEach(() => vi.restoreAllMocks());

  it("emits suggest.request on success and pins searchId/mode/cache fields", async () => {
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
    const { lines, restore } = captureMetrics();

    const res = await suggestRoute.request(
      "http://example.com/api/suggest",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          idea: "a naming assistant for independent builders",
          constraints: { tlds: ["com"], count: 1 },
          turnstileToken: "ok",
        }),
      },
      env,
    );
    // Give any fire-and-forget KV writes a beat to settle (not strictly
    // necessary for the request metric, but mirrors the filters-test pattern).
    await new Promise((r) => setTimeout(r, 5));
    restore();

    expect(res.status).toBe(200);
    const body = (await res.json()) as { searchId: string };

    const requestEvents = lines.filter((l) => l.event === "suggest.request");
    expect(requestEvents.length, "exactly one suggest.request per 200").toBe(1);
    const m = requestEvents[0]!;
    expect(m.v).toBe(METRIC_VERSION);
    expect(m.searchId).toBe(body.searchId);
    expect(m.mode).toBe("explore");
    expect(m.cached).toBe(false); // first call -> cache miss
    expect(m.capHit).toBe(false); // 1 TLD, 1 name -> no truncation
    expect(m.candidatesTotal).toBe(1);
    expect(m.resultsCount).toBe(1);
    expect(m.webRejectedCount).toBe(0); // explore mode skips web screening
    expect(m.namegenMs).toBeGreaterThanOrEqual(0); // LLM call measured
    expect(typeof m.namegenMs).toBe("number");
    expect(m.durationMs).toBeGreaterThanOrEqual(0);
    expect(Number.isInteger(m.durationMs)).toBe(true);
    expect(m.ts).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it("marks cached=true on the second identical request (sugg:v6 hit)", async () => {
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
            idea: "a naming assistant for independent builders",
            constraints: { tlds: ["com"], count: 1 },
            turnstileToken: "ok",
          }),
        },
        env,
      );

    const firstCap = captureMetrics();
    await call();
    await new Promise((r) => setTimeout(r, 5));
    firstCap.restore();

    const secondCap = captureMetrics();
    await call();
    await new Promise((r) => setTimeout(r, 5));
    secondCap.restore();

    const second = secondCap.lines.find((l) => l.event === "suggest.request")!;
    expect(second, "second call must also emit suggest.request").toBeDefined();
    expect(second.cached).toBe(true);
    expect(second.namegenMs).toBeNull(); // cache hit -> no LLM call timed
    expect(run).toHaveBeenCalledTimes(1); // name-gen ran only once
  });

  it("emits suggest.filtered when the hard filter drops candidates", async () => {
    mockFetch();
    const run = vi.fn(async () => ({
      response: JSON.stringify({
        names: [
          { name: "shitlist", brandability: 9 }, // DROPPED by toxic-substring filter
          { name: "namera", brandability: 8 },
        ],
      }),
    }));
    const { kv } = makeKv();
    const env = {
      AVAILABILITY_PROVIDER: "rdap",
      TURNSTILE_SECRET: "secret",
      CACHE: kv,
      AI: { run },
    } as unknown as Env;
    const { lines, restore } = captureMetrics();

    const res = await suggestRoute.request(
      "http://example.com/api/suggest",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          idea: "a naming assistant",
          constraints: { tlds: ["com"], count: 5 },
          turnstileToken: "ok",
        }),
      },
      env,
    );
    await new Promise((r) => setTimeout(r, 10));
    restore();

    expect(res.status).toBe(200);
    const filteredEvents = lines.filter((l) => l.event === "suggest.filtered");
    expect(filteredEvents.length).toBe(1);
    expect(filteredEvents[0]!.dropped).toBe(1);
  });
});
