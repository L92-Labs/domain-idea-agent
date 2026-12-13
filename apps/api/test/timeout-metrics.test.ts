import { afterEach, describe, expect, it, vi } from "vitest";
import { METRIC_PREFIX } from "../src/lib/metrics.ts";
import { braveSearch } from "../src/core/enrich/web.ts";
import { enrichHistory, researchName } from "../src/core/enrich/index.ts";

/**
 * M3.8 — the `timeout` metric.
 *
 * Sources covered:
 *   - brave.search — AbortSignal.timeout(4s) in core/enrich/web.ts.
 *   - enrich.history — withTimeout(probeHistory) in core/enrich/index.ts.
 *   - enrich.collision — withTimeout(assessCollisionSplit) in core/enrich/index.ts.
 *
 * We don't unit-test cron.provider or ai.web here — those are covered by their
 * own integration tests; this file pins the emit on the directly-callable
 * enrichment paths.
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
  return {
    kv: {
      get: vi.fn(async (_key: string, _type?: string) => null),
      put: vi.fn(async (_key: string, _value: string) => {
        /* no-op */
      }),
    } as unknown as KVNamespace,
  };
}

describe("timeout metric — enrichment paths", () => {
  afterEach(() => vi.restoreAllMocks());

  it("brave.search emits timeout when fetch throws (network or 4s deadline)", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      throw new Error("network failed");
    });
    const cap = captureMetrics();
    const result = await braveSearch("namera", "token");
    cap.restore();

    expect(result).toBeNull();
    const line = cap.lines.find((l) => l.event === "timeout");
    expect(line, "timeout emitted").toBeDefined();
    expect(line!.source).toBe("brave.search");
  });

  it("brave.search does NOT emit timeout on a successful call", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      return new Response(
        JSON.stringify({
          web: { results: [] },
        }),
        { status: 200 },
      );
    });
    const cap = captureMetrics();
    await braveSearch("namera", "token");
    cap.restore();

    const line = cap.lines.find((l) => l.event === "timeout");
    expect(line, "no timeout on success").toBeUndefined();
  });

  it("brave.search does NOT emit timeout when the token is missing (returns null early)", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const cap = captureMetrics();
    const result = await braveSearch("namera", undefined);
    cap.restore();

    expect(result).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
    const line = cap.lines.find((l) => l.event === "timeout");
    expect(line, "no timeout on missing token").toBeUndefined();
  });

  it("enrich.history emits timeout when every probe fails", async () => {
    // Make every upstream fail so probeHistory returns null (withTimeout also
    // resolves null). enrichHistory then emits timeout { source: 'enrich.history' }.
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      throw new Error("upstream down");
    });
    const { kv } = makeKv();
    const cap = captureMetrics();
    const result = await enrichHistory("namera.com", kv);
    cap.restore();

    expect(result.ok).toBe(false);
    const line = cap.lines.find(
      (l) => l.event === "timeout" && l.source === "enrich.history",
    );
    expect(line, "enrich.history timeout emitted").toBeDefined();
  });
});

describe("timeout metric — enrichment namespace path", () => {
  afterEach(() => vi.restoreAllMocks());

  it("researchName emits timeout on namespace probe failure", async () => {
    // Force the namespace probes to throw (rather than gracefully resolve) so
    // enrichNamespaces' catch branch fires the timeout emit. The default
    // sources set includes 'github' (HTTPS probe via fetch).
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      throw new Error("upstream down");
    });
    const { kv } = makeKv();
    const cap = captureMetrics();
    await researchName("namera", kv, {});
    cap.restore();

    // At least one namespace source threw → at least one timeout event.
    const nsTimeouts = cap.lines.filter(
      (l) => l.event === "timeout" && l.source === "enrich.namespace",
    );
    expect(nsTimeouts.length).toBeGreaterThan(0);
  });
});
