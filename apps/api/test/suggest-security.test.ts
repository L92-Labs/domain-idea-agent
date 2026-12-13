import { afterEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../src/index.ts";
import { suggestRoute } from "../src/routes/suggest.ts";

const requestBody = {
  idea: "a collaborative naming tool for software builders",
  constraints: { tlds: ["com"], count: 6 },
};

function request(body: unknown, env: Partial<Env> = {}) {
  return suggestRoute.request(
    "http://example.com/api/suggest",
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    },
    env as Env,
  );
}

describe("POST /api/suggest Turnstile gate", () => {
  afterEach(() => vi.restoreAllMocks());

  it("rejects a missing token before any expensive work", async () => {
    const res = await request(requestBody, { TURNSTILE_SECRET: "secret" });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({
      error: { code: "TURNSTILE_REQUIRED", message: "Complete the security check." },
    });
  });

  it("fails closed when the server secret is missing", async () => {
    const res = await request({ ...requestBody, turnstileToken: "token" });
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({
      error: { code: "SERVICE_MISCONFIGURED", message: "Search security is not configured." },
    });
  });

  it("rejects a token that Cloudflare does not verify", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ success: false }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    const res = await request(
      { ...requestBody, turnstileToken: "invalid" },
      { TURNSTILE_SECRET: "secret" },
    );
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({
      error: { code: "TURNSTILE_FAILED", message: "Security check failed. Try again." },
    });
  });
});
