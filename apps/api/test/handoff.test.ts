import { afterEach, describe, expect, it, vi } from "vitest";
import { SELF } from "cloudflare:test";
import { METRIC_PREFIX } from "../src/lib/metrics.ts";
import { CF_REGISTRAR_HANDOFF_URL } from "../src/core/availability/registrar.ts";

/**
 * M3.8 — GET /api/handoff (apps/api/src/routes/handoff.ts).
 *
 * Server-side counted redirect to the account-neutral Cloudflare Registrar
 * handoff URL. The redirect is the navigation itself — the emit happens BEFORE
 * the 302, so a successful log line == a real user actually reached Cloudflare.
 * Works without JS (a direct link click or curl follow still records).
 *
 * Account-neutral (binding): the 302 target is the hardcoded
 * CF_REGISTRAR_HANDOFF_URL — no account id, no operator info. The `domain`
 * query is used ONLY to derive the TLD for the metric; it is never forwarded.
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

describe("GET /api/handoff — counting redirect", () => {
  afterEach(() => vi.restoreAllMocks());

  it("302s to CF_REGISTRAR_HANDOFF_URL (account-neutral, no operator id)", async () => {
    const res = await SELF.fetch(
      "http://example.com/api/handoff?domain=namera.com",
      { redirect: "manual" },
    );
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe(CF_REGISTRAR_HANDOFF_URL);
  });

  it("emits handoff.click with the TLD derived from the domain query", async () => {
    const cap = captureMetrics();
    await SELF.fetch("http://example.com/api/handoff?domain=namera.dev", {
      redirect: "manual",
    });
    cap.restore();

    const line = cap.lines.find((l) => l.event === "handoff.click");
    expect(line, "handoff.click emitted").toBeDefined();
    expect(line!.tld).toBe("dev");
    expect(line!.source).toBe("redirect");
  });

  it("still 302s on a missing domain (the navigation intent was real)", async () => {
    const cap = captureMetrics();
    const res = await SELF.fetch("http://example.com/api/handoff", {
      redirect: "manual",
    });
    cap.restore();
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe(CF_REGISTRAR_HANDOFF_URL);
    // TLD is null but the metric still fires so the operator sees the count.
    const line = cap.lines.find((l) => l.event === "handoff.click");
    expect(line!.tld).toBeNull();
  });

  it("logs tld:null for a malformed domain rather than 400-ing the navigation", async () => {
    const cap = captureMetrics();
    const res = await SELF.fetch(
      "http://example.com/api/handoff?domain=not-a-domain",
      { redirect: "manual" },
    );
    cap.restore();
    // Still redirects — never strand the user on a 4xx for a telemetry route.
    expect(res.status).toBe(302);
    const line = cap.lines.find((l) => l.event === "handoff.click");
    expect(line!.tld).toBeNull();
  });

  it("does not echo the domain in the Location URL (privacy)", async () => {
    const res = await SELF.fetch(
      "http://example.com/api/handoff?domain=super-secret-name.com",
      { redirect: "manual" },
    );
    expect(res.status).toBe(302);
    const loc = res.headers.get("location") ?? "";
    expect(loc).not.toContain("super-secret-name");
    expect(loc).not.toContain("super");
  });

  it("does not require Authorization (anonymous, like /healthz)", async () => {
    const res = await SELF.fetch("http://example.com/api/handoff?domain=x.com", {
      redirect: "manual",
    });
    expect(res.status).toBe(302);
  });
});
