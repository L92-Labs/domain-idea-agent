import { env as cfEnv } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import { app } from "../src/app.ts";
import type { Env } from "../src/index.ts";
import { createUser } from "../src/core/db.ts";
import { generateApiKey } from "../src/core/identity.ts";

// Separate test file => fresh isolated DO storage for `public-logo-daily-budget`,
// so this proves the CONFIGURED cap (not the 1000c default) reaches the DO.
const svg =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><circle cx="27" cy="38" r="15" fill="#000"/><rect x="8" y="8" width="18" height="18" fill="#000"/></svg>';

function logo(name: string, overrides: Partial<Env>, concepts = 1) {
  const env: Env = { ...(cfEnv as unknown as Env), FREE_LOGO_DAILY_BUDGET_CENTS: "48", ...overrides };
  return app.request("https://example.com/api/logo", {
    method: "POST",
    headers: { "content-type": "application/json", "cf-connecting-ip": crypto.randomUUID() },
    body: JSON.stringify({ name, concepts }),
  }, env);
}

describe("free logo budget uses the configured cap", () => {
  it("a 48c cap admits one default 3-concept request, then denies another (FREE_BUDGET_EXHAUSTED)", async () => {
    const run = vi.fn(async () => ({ result: { image: svg } }));
    const ai = { run } as unknown as Ai;
    const first = await logo("CapProofOne", { AI: ai }, 3);
    expect(first.status).toBe(200);
    // The first request settles to 24c (single attempts); another 3-concept
    // request needs 48c more → 72c > 48c cap.
    const second = await logo("CapProofTwo", { AI: ai }, 3);
    expect(second.status).toBe(429);
    expect((await second.json() as { error: { code: string } }).error.code).toBe("FREE_BUDGET_EXHAUSTED");
    expect(run).toHaveBeenCalledTimes(3);
  });

  it("cached concepts do not consume the shared free budget", async () => {
    const run = vi.fn(async () => ({ result: { image: svg } }));
    const ai = { run } as unknown as Ai;
    // Fresh 48c budget in this file is used by the first test; use a distinct
    // name/IP and a dedicated budget check: a repeat of an already-generated
    // request is all cache hits and needs no reservation.
    const env: Env = { ...(cfEnv as unknown as Env), FREE_LOGO_DAILY_BUDGET_CENTS: "1000", AI: ai };
    const body = JSON.stringify({ name: "FreeCachedRepeat", concepts: 3 });
    const call = () => app.request("https://example.com/api/logo", { method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": crypto.randomUUID() }, body }, env);
    expect((await call()).status).toBe(200);
    const callsAfterFirst = run.mock.calls.length;
    for (let i = 0; i < 3; i++) expect((await call()).status).toBe(200);
    expect(run.mock.calls.length).toBe(callsAfterFirst);
  });

  it("slot indexes 3..5 resolve when the client asks for 6 directions (web count 4/6)", async () => {
    const run = vi.fn(async () => ({ result: { image: svg } }));
    const env: Env = { ...(cfEnv as unknown as Env), FREE_LOGO_DAILY_BUDGET_CENTS: "1000", AI: { run } as unknown as Ai };
    const res = await app.request("https://example.com/api/logo", {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": crypto.randomUUID() },
      body: JSON.stringify({ name: "SixthSlot", concepts: 6, concept: 5 }),
    }, env);
    expect(res.status).toBe(200);
    expect((await res.json() as { candidates: unknown[] }).candidates).toHaveLength(1);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("closed free logos return the paused 403, not Pro copy", async () => {
    const res = await logo("Closed", { FREE_LOGO_DAILY_BUDGET_CENTS: "0" });
    expect(res.status).toBe(403);
    const body = await res.json() as { error: { code: string; message: string } };
    expect(body.error.message).toMatch(/paused/);
    expect(body.error.message).not.toMatch(/Pro/);
  });

  it("an unresolvable concept filter returns the 503 contract before any spend (not a 500)", async () => {
    const run = vi.fn();
    const env: Env = { ...(cfEnv as unknown as Env), FREE_LOGO_DAILY_BUDGET_CENTS: "1000", AI: { run } as unknown as Ai };
    const res = await app.request("https://example.com/api/logo", {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": crypto.randomUUID() },
      body: JSON.stringify({ name: "NoSuchConcept", concept: "zzz-not-a-concept" }),
    }, env);
    expect(res.status).toBe(503);
    expect((await res.json() as { error: { code: string } }).error.code).toBe("LOGO_GENERATION_FAILED");
    expect(run).not.toHaveBeenCalled();
  });

  it("free keys without a client IP (MCP subrequests) get independent logo buckets; with an IP they share it", async () => {
    const keys: string[] = [];
    for (const i of [1, 2]) {
      const m = await generateApiKey();
      await createUser((cfEnv as unknown as Env).DB, { id: `u_free_bucket_${i}`, email: `free-bucket-${i}@logo.example`,
        api_key_hash: m.keyHash, api_key_prefix: m.keyPrefix, tier: "free", created_at: Date.now() });
      keys.push(m.rawKey);
    }
    const run = vi.fn(async () => ({ result: { image: svg } }));
    const env: Env = { ...(cfEnv as unknown as Env), FREE_LOGO_DAILY_BUDGET_CENTS: "1000", AI: { run } as unknown as Ai };
    const call = (key: string, ip?: string) => app.request("https://example.com/api/logo", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${key}`, ...(ip ? { "cf-connecting-ip": ip } : {}) },
      body: JSON.stringify({ name: "BucketProof", concepts: 1 }),
    }, env);
    // No client IP: each key has its own 12-token bucket.
    expect((await call(keys[0]!)).headers.get("x-ratelimit-remaining")).toBe("11");
    expect((await call(keys[1]!)).headers.get("x-ratelimit-remaining")).toBe("11");
    // Same client IP: both keys draw from that IP's single bucket.
    const ip = crypto.randomUUID();
    expect((await call(keys[0]!, ip)).headers.get("x-ratelimit-remaining")).toBe("11");
    expect((await call(keys[1]!, ip)).headers.get("x-ratelimit-remaining")).toBe("10");
  }, 20_000);
});
