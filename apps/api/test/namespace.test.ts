import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";

describe("POST /api/namespace rate limiting", () => {
  it("uses its dedicated 30/hour/IP anonymous bucket", async () => {
    // Single source keeps the probe set tiny so the assertion is hermetic and
    // fast; the rate-limit headers are set by the middleware before the handler.
    const res = await SELF.fetch("http://example.com/api/namespace", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "cf-connecting-ip": "203.0.113.51",
      },
      body: JSON.stringify({ name: "domainagent", sources: ["npm"] }),
    });

    expect(res.status).toBe(200);
    expect(res.headers.get("x-ratelimit-limit")).toBe("30");
    expect(res.headers.get("x-ratelimit-remaining")).toBe("29");
  });

  it("shares the bucket across requests from the same IP", async () => {
    const opts = {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "cf-connecting-ip": "203.0.113.52",
      },
      body: JSON.stringify({ name: "domainagent", sources: ["npm"] }),
    } as const;
    const a = await SELF.fetch("http://example.com/api/namespace", opts);
    const b = await SELF.fetch("http://example.com/api/namespace", opts);
    expect(a.headers.get("x-ratelimit-remaining")).toBe("29");
    expect(b.headers.get("x-ratelimit-remaining")).toBe("28");
  });
});
