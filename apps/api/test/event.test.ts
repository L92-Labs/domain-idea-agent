import { afterEach, describe, expect, it, vi } from "vitest";
import { SELF } from "cloudflare:test";
import { METRIC_PREFIX } from "../src/lib/metrics.ts";

/**
 * M3.8 — POST /api/event (apps/api/src/routes/event.ts).
 *
 * Anonymous, allowlisted client-event ingestion. The web client fires one of
 * these per measurable in-product action (copy / shortlist / find-more /
 * refine-language / handoff). The endpoint:
 *   - validates the event name against a fixed allowlist,
 *   - bounds the props payload (string/number/boolean/null, max 64 chars),
 *   - emits the same `cloudflare-worker-metric:` envelope the server uses,
 *   - rate-limits per IP (60/h),
 *   - returns 204 No Content.
 *
 * We drive the full mounted Worker (SELF.fetch) so authMiddleware, CORS, and
 * rateLimit all run end-to-end against miniflare.
 */

/** Drain console.log calls into a list of parsed metric lines. */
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

interface MetricLine {
  prefix: string;
  v: number;
  event: string;
  ts: string;
  [k: string]: unknown;
}

const EVENT_URL = "http://example.com/api/event";

function postEvent(body: unknown, headers: Record<string, string> = {}) {
  return SELF.fetch(EVENT_URL, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

describe("POST /api/event — allowlist + emit", () => {
  afterEach(() => vi.restoreAllMocks());

  it("emits an allowlisted event with its props flattened into the envelope and returns 204", async () => {
    const cap = captureMetrics();
    const res = await postEvent({
      event: "action.copy",
      props: { name: "namera", tld: "com" },
    });
    cap.restore();

    expect(res.status).toBe(204);
    expect(await res.text()).toBe("");

    const lines = cap.lines.filter((l) => l.event === "action.copy");
    expect(lines.length).toBe(1);
    // props are SPREAD into the metric envelope (same convention as
    // suggest.request), so `name` and `tld` are top-level fields on the line.
    expect(lines[0]!.name).toBe("namera");
    expect(lines[0]!.tld).toBe("com");
    expect(lines[0]!.v).toBe(1);
    expect(lines[0]!.ts).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it("emits without props when none are supplied (only envelope fields on the line)", async () => {
    const cap = captureMetrics();
    const res = await postEvent({ event: "action.find_more" });
    cap.restore();

    expect(res.status).toBe(204);
    const line = cap.lines.find((l) => l.event === "action.find_more");
    expect(line, "action.find_more emitted").toBeDefined();
    // Only the canonical envelope fields are present (prefix/v/event/ts).
    expect(line!.prefix).toBe(METRIC_PREFIX);
    expect(line!.v).toBe(1);
  });

  it("emits handoff.click (the conversion event is allowlisted)", async () => {
    const cap = captureMetrics();
    const res = await postEvent({
      event: "handoff.click",
      props: { tld: "dev", source: "client" },
    });
    cap.restore();
    expect(res.status).toBe(204);
    const line = cap.lines.find((l) => l.event === "handoff.click");
    expect(line, "handoff.click emitted").toBeDefined();
    expect(line!.tld).toBe("dev");
  });

  it("rejects an unknown event name with 400 (allowlist is the contract)", async () => {
    const cap = captureMetrics();
    const res = await postEvent({ event: "user.typed", props: {} });
    cap.restore();
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("VALIDATION_ERROR");
    // Critical: nothing was emitted for the rejected event.
    expect(cap.lines.some((l) => l.event === "user.typed")).toBe(false);
  });

  it("rejects a payload whose string value exceeds 64 chars (label sink guard)", async () => {
    const res = await postEvent({
      event: "action.copy",
      props: { long: "x".repeat(65) },
    });
    expect(res.status).toBe(400);
  });

  it("rejects a non-primitive prop value (nested objects are not a payload sink)", async () => {
    const res = await postEvent({
      event: "action.copy",
      props: { nested: { a: 1 } },
    });
    expect(res.status).toBe(400);
  });

  it("rejects a malformed JSON body with 400 (never 500)", async () => {
    const res = await SELF.fetch(EVENT_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "not json",
    });
    expect(res.status).toBe(400);
  });

  it("does not require Authorization (anonymous ingestion)", async () => {
    // No auth header at all. If auth were required, this would 401.
    const res = await postEvent({ event: "action.compare_open" });
    expect(res.status).toBe(204);
  });

  it("emits with the standard metric prefix so the same tail query catches it", async () => {
    const cap = captureMetrics();
    await postEvent({ event: "action.shortlist_add", props: { name: "namera" } });
    cap.restore();
    const line = cap.lines.find((l) => l.event === "action.shortlist_add");
    expect(line!.prefix).toBe(METRIC_PREFIX);
  });
});
