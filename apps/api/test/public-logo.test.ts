import { env as cfEnv } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import { app } from "../src/app.ts";
import type { Env } from "../src/index.ts";
import type { RateLimiter } from "../src/do/rate-limiter.ts";
import { freeLogoBudgetCents, freeLogosOpen } from "../src/middleware/requirePro.ts";
import { logoSpendKey } from "../src/core/logo/spend.ts";

const env: Env = { ...cfEnv as unknown as Env,
  FREE_LOGO_DAILY_BUDGET_CENTS: "1000", PRO_GATED: "true" };
function request(path: string, body: object = {}, overrides: Partial<Env> = {}, ip = crypto.randomUUID()) {
  return app.request(`https://example.com${path}`, { method: "POST",
    headers: { "content-type": "application/json", "cf-connecting-ip": ip },
    body: JSON.stringify(body) }, { ...env, ...overrides });
}

describe("permanent free logos", () => {
  it("opens initial generation without opening refinement or deepcheck", async () => {
    expect((await request("/api/logo")).status).toBe(400);
    expect((await request("/api/logo/refine")).status).toBe(403);
    expect((await request("/api/deepcheck")).status).toBe(403);
    const professional = await request("/api/suggest", { idea: "A tool for developers",
      constraints: { tlds: ["com"], count: 1, searchMode: "professional" } });
    expect((await professional.json() as { error: { code: string } }).error.code).toBe("forbidden");
  });

  it("has no expiry date: open by default with the $10/day budget", () => {
    expect(freeLogoBudgetCents({})).toBe(1000);
    expect(freeLogosOpen({})).toBe(true);
    expect(freeLogoBudgetCents({ FREE_LOGO_DAILY_BUDGET_CENTS: "250" })).toBe(250);
    expect(freeLogoBudgetCents({ FREE_LOGO_DAILY_BUDGET_CENTS: 1000 })).toBe(1000);
  });

  it("kill switch and invalid values close free logos (fail closed)", async () => {
    const values = ["0", "-5", "1O00", "2.5", " 100", "", "10", "16", "47"] as const;
    for (const value of values) expect(freeLogosOpen({ FREE_LOGO_DAILY_BUDGET_CENTS: value })).toBe(false);
    const statuses = await Promise.all(values.map(async (value) =>
      (await request("/api/logo", {}, { FREE_LOGO_DAILY_BUDGET_CENTS: value })).status));
    expect(statuses).toEqual(values.map(() => 403));
    for (const value of [-1, 2.5, Number.NaN, ["1000"], [1000], { cents: 1000 }, true]) {
      expect(freeLogosOpen({ FREE_LOGO_DAILY_BUDGET_CENTS: value })).toBe(false);
    }
  }, 20_000);

  it("enforces 12 requests per IP even when requests arrive concurrently", async () => {
    const ip = crypto.randomUUID();
    const responses = await Promise.all(Array.from({ length: 14 }, () => request("/api/logo", {}, {}, ip)));
    expect(responses.filter(r => r.status === 400)).toHaveLength(12);
    expect(responses.filter(r => r.status === 429)).toHaveLength(2);
  });

  it("caps public requests at three paid concepts", async () => {
    const run = vi.fn(async () => ({ result: { image:
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><circle cx="27" cy="38" r="15" fill="#000"/><rect x="8" y="8" width="18" height="18" fill="#000"/></svg>' } }));
    const response = await request("/api/logo", { name: "PublicBetaProof", concepts: 6 },
      { AI: { run } as unknown as Ai });
    expect(response.status).toBe(200);
    expect(run).toHaveBeenCalledTimes(3);
  });

  it("an over-share caller can still re-fetch cached results (all-cached requests skip the spend pre-check)", async () => {
    const image =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><circle cx="27" cy="38" r="15" fill="#000"/><rect x="8" y="8" width="18" height="18" fill="#000"/></svg>';
    const run = vi.fn(async () => ({ result: { image } }));
    const ip = crypto.randomUUID();
    const first = await request("/api/logo", { name: "CacheRefetch", concepts: 1 },
      { AI: { run } as unknown as Ai }, ip);
    expect(first.status).toBe(200);
    // Simulate same-day spend accrued past the fair-share on OTHER requests
    // (quality retries + rejected concepts are recorded since R12#1, so the
    // ledger can exceed the single-pass estimate without any race).
    await (cfEnv as unknown as Env).CACHE.put(logoSpendKey(`ip:${ip}`), "6");
    // The identical repeat is all cache hits: $0 cost, so the per-caller
    // pre-check must not deny it.
    const repeat = await request("/api/logo", { name: "CacheRefetch", concepts: 1 },
      { AI: { run } as unknown as Ai }, ip);
    expect(repeat.status).toBe(200);
    expect((await repeat.json() as { candidates: unknown[] }).candidates).toHaveLength(1);
    expect(run).toHaveBeenCalledTimes(1); // served from cache — no new paid call
  });

  it("a concurrent free burst cannot exceed the per-caller fair-share (atomic half-pool ledger)", async () => {
    const image =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><circle cx="27" cy="38" r="15" fill="#000"/><rect x="8" y="8" width="18" height="18" fill="#000"/></svg>';
    // Deterministic reservation barrier (R15): block every live call until
    // the two expected share-denials have actually answered, so no early
    // settle can hand 24c back to the share ledger before the 11th/12th
    // requests reserve — the CI-scheduling race Claude flagged. If the
    // ledger ever admits ≠10, the barrier never releases and the test fails
    // on its own timeout instead of passing by luck.
    let release!: () => void;
    const barrier = new Promise<void>(r => { release = r; });
    const run = vi.fn(async () => {
      await barrier;
      return { result: { image } };
    });
    const ip = crypto.randomUUID();
    const shared = env.RATE_LIMITER.get(env.RATE_LIMITER.idFromName("public-logo-daily-budget")) as DurableObjectStub<RateLimiter>;
    // 12 concurrent 3-concept requests (12/h/IP admits exactly 12). The KV
    // pre-check passes all of them (read-before-write), but the atomic
    // fair-share ledger admits exactly 10 worst-case 48c reservations into
    // its 500c half-pool cap (10 × 48 = 480 ≤ 500).
    // Exact shared-pool accounting: 10 kept requests × 48c reserved, each
    // settled back 24c (3 single-attempt concepts), and the 2 share-denials
    // RELEASED their 48c bookings → Δ240c. A leaked release would read
    // Δ336c (240 + 2×48); a missed settle would read Δ480c.
    const before = await shared.dailyBudgetUsed();
    const sent = Array.from({ length: 12 }, () =>
      Promise.resolve(request("/api/logo", { name: `Burst${crypto.randomUUID()}`, concepts: 3 },
        { AI: { run } as unknown as Ai }, ip)));
    let settled429 = 0;
    const responses = await Promise.all(sent.map(p => p.then(r => {
      if (r.status === 429 && ++settled429 === 2) release();
      return r;
    })));
    expect(await shared.dailyBudgetUsed() - before).toBe(240);
    expect(responses.filter(r => r.status === 200)).toHaveLength(10);
    const denied = responses.filter(r => r.status === 429);
    expect(denied).toHaveLength(2);
    for (const r of denied) {
      expect((await r.json() as { error: { code: string } }).error.code).toBe("FREE_DAILY_LIMIT_REACHED");
    }
    // Each fair-share denial released its shared booking, so the pool still
    // serves a different caller.
    const other = await request("/api/logo", { name: "OtherIpBurst", concepts: 1 },
      { AI: { run } as unknown as Ai }, crypto.randomUUID());
    expect(other.status).toBe(200);
  }, 30_000);

  it("a THROWN fair-share RPC fails closed and strands no shared credits", async () => {
    const image =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><circle cx="27" cy="38" r="15" fill="#000"/><rect x="8" y="8" width="18" height="18" fill="#000"/></svg>';
    const run = vi.fn(async () => ({ result: { image } }));
    // Fault injection: wrap the REAL namespace so only the per-caller share
    // ledger's RPC throws; the rate limiter and the shared pool delegate.
    const real = (cfEnv as unknown as Env).RATE_LIMITER;
    let sabotage = false;
    const faultRl = {
      idFromName: (name: string) => { sabotage = name.startsWith("logo-spend:"); return real.idFromName(name); },
      get: (id: DurableObjectId, opts?: unknown) => {
        const stub = real.get(id, opts as Parameters<typeof real.get>[1]);
        if (!sabotage) return stub;
        return new Proxy(stub as object, {
          get(target, prop, receiver) {
            if (prop === "reserveDailyBudgetForDay") {
              return () => { throw new Error("fault: share ledger RPC failed"); };
            }
            return Reflect.get(target, prop, receiver);
          },
        });
      },
    } as unknown as Env["RATE_LIMITER"];
    const shared = env.RATE_LIMITER.get(env.RATE_LIMITER.idFromName("public-logo-daily-budget")) as DurableObjectStub<RateLimiter>;
    const before = await shared.dailyBudgetUsed();
    const res = await request("/api/logo", { name: "FaultShare", concepts: 1 },
      { AI: { run } as unknown as Ai, RATE_LIMITER: faultRl }, crypto.randomUUID());
    // Fail closed (500, no paid call) — and the 16c shared booking made just
    // before the fault is RELEASED, not stranded until the UTC reset.
    expect(res.status).toBe(500);
    expect(run).not.toHaveBeenCalled();
    expect(await shared.dailyBudgetUsed() - before).toBe(0);
  }, 30_000);

  it("a sub-default DAILY_LOGO_SPEND_CAP_USD cannot silently break the free tier (48c floor wins)", async () => {
    const image =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><circle cx="27" cy="38" r="15" fill="#000"/><rect x="8" y="8" width="18" height="18" fill="#000"/></svg>';
    const run = vi.fn(async () => ({ result: { image } }));
    const ip = crypto.randomUUID();
    const overrides = { AI: { run } as unknown as Ai, DAILY_LOGO_SPEND_CAP_USD: 0.25 };
    // Share = min(max(1000c/200, 0.48), max(0.25, 0.48)) = 0.48 — exactly one
    // default request's worth. The tier still serves the default request;
    // the tiny cap keeps binding PRO keys exactly (logo-caller-spend tests).
    expect((await request("/api/logo", { name: "FloorWinsA", concepts: 3 }, overrides, ip)).status).toBe(200);
    const second = await request("/api/logo", { name: "FloorWinsB", concepts: 3 }, overrides, ip);
    expect(second.status).toBe(429);
    expect((await second.json() as { error: { code: string } }).error.code).toBe("FREE_DAILY_LIMIT_REACHED");
  });

  it("free callers: per-caller fair-share bound, truthful codes, shared budget still governs", async () => {
    const image =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><circle cx="27" cy="38" r="15" fill="#000"/><rect x="8" y="8" width="18" height="18" fill="#000"/></svg>';
    const run = vi.fn(async () => ({ result: { image } }));
    // Default budget 1000c → free per-caller cap = $5. A caller with $6
    // pre-recorded is over their OWN allowance: the answer is the reset-aware
    // FREE_DAILY_LIMIT_REACHED (never the generic RATE_LIMITED "slow down"
    // body), even while the shared pool still has room.
    const ip = crypto.randomUUID();
    await (cfEnv as unknown as Env).CACHE.put(logoSpendKey(`ip:${ip}`), "6");
    const limited = await request("/api/logo", { name: "OverFairShare", concepts: 1 },
      { AI: { run } as unknown as Ai }, ip);
    expect(limited.status).toBe(429);
    expect((await limited.json() as { error: { code: string } }).error.code).toBe("FREE_DAILY_LIMIT_REACHED");
    // Under the fair-share cap but shared budget exhausted → the shared
    // FREE_BUDGET_EXHAUSTED answer, not the per-caller one.
    const ip2 = crypto.randomUUID();
    const stub = env.RATE_LIMITER.get(env.RATE_LIMITER.idFromName("public-logo-daily-budget")) as DurableObjectStub<RateLimiter>;
    for (const cents of [512, 256, 128, 64, 32, 16, 8, 4, 2, 1]) {
      await stub.reserveDailyBudget(cents, 1000);
    }
    const denial = await request("/api/logo", { name: "SharedGone", concepts: 1 },
      { AI: { run } as unknown as Ai }, ip2);
    expect(denial.status).toBe(429);
    expect((await denial.json() as { error: { code: string } }).error.code).toBe("FREE_BUDGET_EXHAUSTED");
    // The fair-share cap scales with the configured shared budget: 200c → $1,
    // so $1.5 pre-recorded is already over the caller's own allowance.
    const ip3 = crypto.randomUUID();
    await (cfEnv as unknown as Env).CACHE.put(logoSpendKey(`ip:${ip3}`), "1.5");
    const scaled = await request("/api/logo", { name: "ScaledCap", concepts: 1 },
      { AI: { run } as unknown as Ai, FREE_LOGO_DAILY_BUDGET_CENTS: "200" }, ip3);
    expect(scaled.status).toBe(429);
    expect((await scaled.json() as { error: { code: string } }).error.code).toBe("FREE_DAILY_LIMIT_REACHED");
    expect(run).not.toHaveBeenCalled();
  });

  it("atomically reserves a fixed daily budget with no concurrent overshoot", async () => {
    const stub = env.RATE_LIMITER.get(env.RATE_LIMITER.idFromName(crypto.randomUUID())) as DurableObjectStub<RateLimiter>;
    const results = await Promise.all(Array.from({ length: 20 }, () => stub.reserveDailyBudget(16, 100)));
    expect(results.filter(Boolean)).toHaveLength(6);
    expect(await stub.reserveDailyBudget(5, 100)).toBe(false);
    expect(await stub.reserveDailyBudget(4, 100)).toBe(true);
    expect(await stub.reserveDailyBudget(1, 100)).toBe(false);
  });

  it("blocks public generation before AI when the global budget is exhausted", async () => {
    const stub = env.RATE_LIMITER.get(env.RATE_LIMITER.idFromName("public-logo-daily-budget")) as DurableObjectStub<RateLimiter>;
    // Fill the remaining budget in at most ten RPCs, including prior reservations.
    for (const cents of [512, 256, 128, 64, 32, 16, 8, 4, 2, 1]) {
      await stub.reserveDailyBudget(cents, 1000);
    }
    const run = vi.fn();
    const response = await request("/api/logo", { name: "BudgetBlockedProof" },
      { AI: { run } as unknown as Ai });
    expect(response.status).toBe(429);
    expect((await response.json() as { error: { code: string } }).error.code).toBe("FREE_BUDGET_EXHAUSTED");
    expect(run).not.toHaveBeenCalled();
  });
});
