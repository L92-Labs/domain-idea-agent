import { env, SELF } from "cloudflare:test";
import { describe, it, expect } from "vitest";

// Spec §4: GET /healthz -> { ok: true, provider: "registrar"|"rdap" }
describe("GET /healthz", () => {
  it("returns ok with the active provider", async () => {
    const res = await SELF.fetch("http://example.com/healthz");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; provider: string };
    expect(body.ok).toBe(true);
    // ADR-4 default: rdap fallback until Registrar beta is confirmed.
    expect(body.provider).toBe("rdap");
    // Sanity: the env binding is also wired.
    expect((env as unknown as { AVAILABILITY_PROVIDER: string }).AVAILABILITY_PROVIDER).toBe("rdap");
  });

  it("returns the standard JSON envelope for unknown routes", async () => {
    const res = await SELF.fetch("http://example.com/api/does-not-exist");
    expect(res.status).toBe(404);
    expect(res.headers.get("content-type")).toContain("application/json");
    expect(await res.json()).toEqual({
      error: { code: "NOT_FOUND", message: "Route not found." },
    });
  });
});
