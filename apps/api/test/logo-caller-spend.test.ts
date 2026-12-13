import { env as cfEnv } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import { app } from "../src/app.ts";
import type { Env } from "../src/index.ts";
import { createUser } from "../src/core/db.ts";
import { generateApiKey } from "../src/core/identity.ts";
import { logoSpendKey, checkLogoSpend, addLogoSpend, clientIpFromHeaders } from "../src/core/logo/spend.ts";
import type { RateLimiter } from "../src/do/rate-limiter.ts";

// Codex PR #5 review: the KV per-caller spend guard is non-atomic, so a Pro key
// bursting concurrent uncached requests could all pass the same pre-spend read.
// The per-caller DO reservation must bound the burst to the daily cap.
const svg =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><circle cx="27" cy="38" r="15" fill="#000"/><rect x="8" y="8" width="18" height="18" fill="#000"/></svg>';

async function proKey(id: string): Promise<string> {
  const m = await generateApiKey();
  await createUser((cfEnv as unknown as Env).DB, { id, email: `${id}@logo.example`,
    api_key_hash: m.keyHash, api_key_prefix: m.keyPrefix, tier: "pro", created_at: Date.now() });
  return m.rawKey;
}

function post(path: string, key: string, body: object, env: Env) {
  return app.request(`https://example.com${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${key}`, "cf-connecting-ip": "198.51.100.78" },
    body: JSON.stringify(body),
  }, env);
}

describe("per-caller logo spend is reserved atomically", () => {
  it("a concurrent Pro burst cannot exceed DAILY_LOGO_SPEND_CAP_USD", async () => {
    const m = await generateApiKey();
    await createUser((cfEnv as unknown as Env).DB, { id: "u_pro_burst", email: "pro-burst@logo.example",
      api_key_hash: m.keyHash, api_key_prefix: m.keyPrefix, tier: "pro", created_at: Date.now() });
    let n = 0;
    const run = vi.fn(async () => ({ result: { image: svg.replace("r=\"15\"", `r="${(n++ % 20) + 5}"`) } }));
    // $1/day cap = 100c; one 6-concept request reserves 96c, so only ONE of the
    // concurrent requests may reach the model.
    const env: Env = { ...(cfEnv as unknown as Env), AI: { run } as unknown as Ai,
      DAILY_LOGO_SPEND_CAP_USD: 1, FREE_LOGO_DAILY_BUDGET_CENTS: "0" };
    const responses = await Promise.all(Array.from({ length: 10 }, (_, i) =>
      app.request("https://example.com/api/logo", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${m.rawKey}`,
          "cf-connecting-ip": "198.51.100.77" },
        body: JSON.stringify({ name: `ProBurst${i}`, concepts: 6 }),
      }, env)));
    const ok = responses.filter((r) => r.status === 200).length;
    expect(ok).toBe(1);
    expect(responses.filter((r) => r.status === 429)).toHaveLength(9);
    expect(run.mock.calls.length).toBeLessThanOrEqual(12); // 6 images + at most 6 quality retries
  }, 30_000);

  it("cached repeats reserve nothing, even right at the cap (6-concept repeat)", async () => {
    const key = await proKey("u_pro_cached");
    const run = vi.fn(async () => ({ result: { image: svg.replace("r=\"15\"", `r="${run.mock.calls.length + 5}"`) } }));
    // $1 cap = 100c; the first 6-concept request reserves 96c. Identical
    // repeats are full cache hits and must not need another reservation.
    const env: Env = { ...(cfEnv as unknown as Env), AI: { run } as unknown as Ai,
      DAILY_LOGO_SPEND_CAP_USD: 1, FREE_LOGO_DAILY_BUDGET_CENTS: "0" };
    const body = { name: "CachedRepeat", concepts: 6 };
    for (let i = 0; i < 5; i++) {
      expect((await post("/api/logo", key, body, env)).status).toBe(200);
    }
    expect(run.mock.calls.length).toBe(6);
  }, 30_000);

  it("single-attempt live work settles to real spend (8c/image), not the 16c worst case", async () => {
    const key = await proKey("u_pro_settle");
    let n = 0;
    const run = vi.fn(async () => ({ result: { image: svg.replace("r=\"15\"", `r="${(n++ % 40) + 5}"`) } }));
    const env: Env = { ...(cfEnv as unknown as Env), AI: { run } as unknown as Ai,
      DAILY_LOGO_SPEND_CAP_USD: 1, FREE_LOGO_DAILY_BUDGET_CENTS: "0" };
    let ok = 0;
    for (let i = 0; i < 14; i++) {
      const res = await post("/api/logo", key, { name: `Settle${i}`, concepts: 1 }, env);
      if (res.status === 200) ok += 1;
    }
    // 100c cap: each request reserves 16c then settles to 8c → 11 fit
    // (8×11 + 16 > 100 denies the 12th). Without settling only 6 would fit.
    expect(ok).toBe(11);
  }, 60_000);

  it("a concurrent Pro refine burst cannot exceed the cap", async () => {
    const key = await proKey("u_pro_refine_burst");
    let n = 0;
    // Deterministic reservation barrier (R17): block AI completion until the
    // five expected denials have answered, so an early settle (60c → 30c)
    // cannot make room under the 100c cap for a second reservation before
    // the burst finishes reserving — the same CI-scheduling race class the
    // free-burst test guards against. If more than one is ever admitted the
    // barrier never releases and the test fails on its own timeout.
    let release!: () => void;
    const barrier = new Promise<void>(r => { release = r; });
    const run = vi.fn(async () => {
      await barrier;
      return { result: { image: svg.replace("r=\"15\"", `r="${(n++ % 20) + 5}"`) } };
    });
    // $1 cap = 100c; each uncached refine reserves 60c => only ONE may run.
    const env: Env = { ...(cfEnv as unknown as Env), AI: { run } as unknown as Ai,
      DAILY_LOGO_SPEND_CAP_USD: 1, FREE_LOGO_DAILY_BUDGET_CENTS: "0" };
    const sent = Array.from({ length: 6 }, (_, i) =>
      Promise.resolve(post("/api/logo/refine", key, { name: `RefineBurst${i}`, markSvg: svg.replace("r=\"15\"", `r="${i + 30}"`) }, env)));
    let denied = 0;
    const responses = await Promise.all(sent.map(p => p.then(r => {
      if (r.status === 429 && ++denied === 5) release();
      return r;
    })));
    expect(responses.filter((r) => r.status === 200)).toHaveLength(1);
    expect(responses.filter((r) => r.status === 429)).toHaveLength(5);
    expect(run.mock.calls.length).toBeLessThanOrEqual(2);
  }, 30_000);

  it("a fresh day's ledger is seeded from spend already recorded in KV (rollout day)", async () => {
    const key = await proKey("u_pro_seeded");
    // $4.00 already recorded today by the KV guard before this ledger existed.
    await (cfEnv as unknown as Env).CACHE.put(logoSpendKey("key:u_pro_seeded"), "4");
    let n = 0;
    const run = vi.fn(async () => ({ result: { image: svg.replace("r=\"15\"", `r="${(n++ % 20) + 5}"`) } }));
    // $5 cap: 400c seed + 96c (one 6-concept request) = 496c fits; a second does not.
    const env: Env = { ...(cfEnv as unknown as Env), AI: { run } as unknown as Ai,
      DAILY_LOGO_SPEND_CAP_USD: 5, FREE_LOGO_DAILY_BUDGET_CENTS: "0" };
    const responses = await Promise.all(Array.from({ length: 3 }, (_, i) =>
      post("/api/logo", key, { name: `Seeded${i}`, concepts: 6 }, env)));
    expect(responses.filter((r) => r.status === 200)).toHaveLength(1);
    expect(responses.filter((r) => r.status === 429)).toHaveLength(2);
  }, 30_000);

  it("a refine that fails on its first attempt releases the unused retry slot", async () => {
    const key = await proKey("u_pro_refine_fail");
    let calls = 0;
    const run = vi.fn(async () => {
      calls += 1;
      if (calls === 1) throw new Error("upstream network error"); // ambiguous: no retry
      return { result: { image: svg.replace('r="15"', 'r="33"') } };
    });
    // 90c cap: failed refine reserves 60c and settles to 30c; the next refine
    // then fits (30 + 60 = 90). Without settling, 60 + 60 = 120 > 90 → 429.
    const env: Env = { ...(cfEnv as unknown as Env), AI: { run } as unknown as Ai,
      DAILY_LOGO_SPEND_CAP_USD: 0.9, FREE_LOGO_DAILY_BUDGET_CENTS: "0" };
    const first = await post("/api/logo/refine", key, { name: "RefineFail", markSvg: svg }, env);
    expect(first.status).toBe(503);
    const second = await post("/api/logo/refine", key, { name: "RefineFail2", markSvg: svg.replace('r="15"', 'r="34"') }, env);
    expect(second.status).toBe(200);
  }, 30_000);

  it("/api/logo: a first-attempt failure returns 8c; two quality misses keep the full 16c", async () => {
    const junk = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><circle cx="27" cy="38" r="15" fill="#000"/></svg>';
    // 24c cap. Ambiguous failure on the only attempt → settles to 8c, so a
    // following 1-concept request (16c) fits: 8 + 16 = 24.
    const keyA = await proKey("u_pro_logo_fail_once");
    let a = 0;
    const runA = vi.fn(async () => {
      a += 1;
      if (a === 1) throw new Error("upstream network error"); // no retry
      return { result: { image: svg.replace('r="15"', `r="${a + 50}"`) } };
    });
    const envA: Env = { ...(cfEnv as unknown as Env), AI: { run: runA } as unknown as Ai,
      DAILY_LOGO_SPEND_CAP_USD: 0.24, FREE_LOGO_DAILY_BUDGET_CENTS: "0" };
    expect((await post("/api/logo", keyA, { name: "FailOnce", concepts: 1 }, envA)).status).toBe(503);
    expect((await post("/api/logo", keyA, { name: "AfterFail", concepts: 1 }, envA)).status).toBe(200);

    // Two quality misses (both attempts billed) keep 16c: 16 + 16 = 32 > 24.
    const keyB = await proKey("u_pro_logo_two_misses");
    let b = 0;
    const runB = vi.fn(async () => {
      b += 1;
      return { result: { image: b <= 2 ? junk : svg.replace('r="15"', `r="${b + 60}"`) } };
    });
    const envB: Env = { ...envA, AI: { run: runB } as unknown as Ai };
    expect((await post("/api/logo", keyB, { name: "TwoMisses", concepts: 1 }, envB)).status).toBe(503);
    expect((await post("/api/logo", keyB, { name: "AfterMisses", concepts: 1 }, envB)).status).toBe(429);
  }, 30_000);

  it("a rejected concept's billed attempts count toward the request spend (KV + estimatedCostUsd)", async () => {
    const junk = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><circle cx="27" cy="38" r="15" fill="#000"/></svg>';
    // Concept 0 (Monogram) quality-fails BOTH attempts and rejects; concept 1
    // succeeds on its first attempt. Recraft bills all three calls.
    const run = vi.fn(async (_model: unknown, params: { prompt: string }) =>
      params.prompt.toLowerCase().includes("monogram")
        ? { result: { image: junk } }
        : { result: { image: svg.replace('r="15"', 'r="52"') } });
    const key = await proKey("u_pro_mixed_reject");
    const env: Env = { ...(cfEnv as unknown as Env), AI: { run } as unknown as Ai,
      FREE_LOGO_DAILY_BUDGET_CENTS: "0" };
    const res = await post("/api/logo", key, { name: "MixedReject", concepts: 2 }, env);
    expect(res.status).toBe(200);
    const body = await res.json() as { candidates: unknown[]; budget: { estimatedCostUsd: number } };
    expect(body.candidates).toHaveLength(1);
    expect(run).toHaveBeenCalledTimes(3);
    // 2 billed attempts for the rejected concept (0.16) + 1 survivor (0.08).
    expect(body.budget.estimatedCostUsd).toBeCloseTo(0.24, 3);
    expect(Number(await (cfEnv as unknown as Env).CACHE.get(logoSpendKey("key:u_pro_mixed_reject")))).toBeCloseTo(0.24, 3);
  }, 30_000);

  it("spend plumbing pins one UTC day across the pre-check, the DO ledger, and the KV write", async () => {
    const e = cfEnv as unknown as Env;
    // The pre-check reports the day its total belongs to.
    const check = await checkLogoSpend(e.CACHE, "ip:daypin", 0.08, 5);
    expect(check.day).toBe(new Date().toISOString().slice(0, 10));
    // addLogoSpend records on the REQUEST's day, not on whenever it lands.
    await addLogoSpend(e.CACHE, "ip:daypin", 0.16, "2000-01-02");
    expect(await e.CACHE.get("logo:spend:2000-01-02:ip:daypin")).toBe("0.16");
    expect(await e.CACHE.get(`logo:spend:${check.day}:ip:daypin`)).toBeNull();
    // The DO books (seeded) + releases on the pinned day; today stays separate.
    const stub = e.RATE_LIMITER.get(e.RATE_LIMITER.idFromName("daypin-ledger")) as DurableObjectStub<RateLimiter>;
    expect(await stub.reserveDailyBudgetForDay(16, 100, 24, "2000-01-02")).toBe("2000-01-02");
    await stub.releaseDailyBudget("2000-01-02", 8);
    expect(await stub.reserveDailyBudgetForDay(70, 100, 0, "2000-01-02")).toBeNull(); // 32 + 70 > 100
    expect(await stub.reserveDailyBudget(9, 100)).toBe(true); // today, unseeded by the pinned day
  });

  it("clientIpFromHeaders: cf-connecting-ip wins, then the first xff hop, else nothing", () => {
    const h = (entries: Record<string, string>) =>
      ({ get: (n: string) => entries[n] ?? entries[n.toLowerCase()] ?? null });
    expect(clientIpFromHeaders(h({ "cf-connecting-ip": "1.1.1.1", "x-forwarded-for": "2.2.2.2, 3.3.3.3" }))).toBe("1.1.1.1");
    expect(clientIpFromHeaders(h({ "x-forwarded-for": "2.2.2.2, 3.3.3.3" }))).toBe("2.2.2.2");
    expect(clientIpFromHeaders(h({}))).toBeUndefined();
    expect(clientIpFromHeaders(h({ "x-forwarded-for": "  " }))).toBeUndefined();
    expect(clientIpFromHeaders(h({ "cf-connecting-ip": "" }))).toBeUndefined();
  });

  it("a free key and anon traffic from one IP share a single fair-share bucket (R3#3 alignment)", async () => {
    const e = cfEnv as unknown as Env;
    const run = vi.fn(async () => ({ result: { image: svg.replace('r="15"', 'r="53"') } }));
    const ip = crypto.randomUUID();
    // Anon traffic from this IP already drew $4.96 of the $5 share.
    await e.CACHE.put(logoSpendKey(`ip:${ip}`), "4.96");
    // A FREE self-serve key used from the SAME IP: the fair-share pre-check
    // must read ip:<ip> (NOT key:<userId>) → over the share → 429.
    const mat = await generateApiKey();
    await createUser(e.DB, { id: "u_free_share", email: "free-share@logo.example",
      api_key_hash: mat.keyHash, api_key_prefix: mat.keyPrefix, tier: "free", created_at: Date.now() });
    const env: Env = { ...e, AI: { run } as unknown as Ai, FREE_LOGO_DAILY_BUDGET_CENTS: "1000" };
    const res = await app.request("https://example.com/api/logo", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${mat.rawKey}`, "cf-connecting-ip": ip },
      body: JSON.stringify({ name: "SharedShareKey", concepts: 1 }),
    }, env);
    expect(res.status).toBe(429);
    expect((await res.json() as { error: { code: string } }).error.code).toBe("FREE_DAILY_LIMIT_REACHED");
    // The same free key from a DIFFERENT IP has a fresh share.
    const ip2 = crypto.randomUUID();
    const res2 = await app.request("https://example.com/api/logo", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${mat.rawKey}`, "cf-connecting-ip": ip2 },
      body: JSON.stringify({ name: "SharedShareKey", concepts: 1 }),
    }, env);
    expect(res2.status).toBe(200);
    expect(run).toHaveBeenCalledTimes(1);
    // The charge must land on the IP bucket (write path = share path): a
    // regression that records via resolveLogoCaller would fill key:<userId>
    // instead and let one machine draw both shares.
    expect(Number(await e.CACHE.get(logoSpendKey(`ip:${ip2}`)))).toBeCloseTo(0.08, 3);
    expect(await e.CACHE.get(logoSpendKey("key:u_free_share"))).toBeNull();
  }, 30_000);
});
