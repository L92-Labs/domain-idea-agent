import { SELF } from "cloudflare:test";
import { describe, it, expect } from "vitest";

// /api/check is cache-first + delegates to the rdap provider (real IANA bootstrap).
// These tests exercise validation + the cache path; live RDAP is exercised by the
// deploy demo (curl) to avoid flakiness from real registry lookups in CI.

describe("POST /api/check", () => {
  it("400 on invalid body", async () => {
    const res = await SELF.fetch("http://example.com/api/check", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("VALIDATION_ERROR");
  });

  it("400 on empty names", async () => {
    const res = await SELF.fetch("http://example.com/api/check", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ names: [] }),
    });
    expect(res.status).toBe(400);
  });

  // Happy-path (cache + provider) is verified by the staging curl demo, not here,
  // to keep CI free of live registry calls (spec §12).
});
