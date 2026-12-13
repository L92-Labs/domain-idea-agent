import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";

/**
 * POST /api/deepcheck is Pro-only as of M3.5 (decision #8). An anonymous caller
 * is rate-limited against the 50/hour/IP anon bucket (the rate-limit middleware
 * runs first and stamps `X-RateLimit-Limit`), then the Pro gate returns 403
 * `forbidden`. A verified Pro key reaches the handler — that path is covered by
 * entitlement.test.ts (which seeds a real Pro user in D1).
 */
describe("POST /api/deepcheck", () => {
  it("anon is Pro-gated: 403 forbidden, after the 50/hour/IP anon bucket is applied", async () => {
    const res = await SELF.fetch("http://example.com/api/deepcheck", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "cf-connecting-ip": "203.0.113.50",
      },
      body: JSON.stringify({ name: "domainagent" }),
    });

    // Pro gate (requirePro) returns 403 forbidden — NOT a 429.
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({
      error: { code: "forbidden", message: "This feature requires a Pro API key." },
    });
    // The rate-limit middleware still ran first and stamped the anon bucket.
    expect(res.headers.get("x-ratelimit-limit")).toBe("50");
  });
});
