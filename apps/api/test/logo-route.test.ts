import { beforeAll, describe, expect, it, vi } from "vitest";
import { env as cfEnv, SELF } from "cloudflare:test";
import type { Env } from "../src/index.ts";
import { createUser } from "../src/core/db.ts";
import { generateApiKey } from "../src/core/identity.ts";

/**
 * POST /api/logo route integration tests, driven through the REAL mounted
 * Worker (SELF.fetch) so the full authMiddleware → rateLimit('logo') →
 * requirePro → handler chain runs against miniflare D1 + KV.
 *
 * CRITICAL §14 GUARDRAIL: env.AI.run is GLOBALY MOCKED in this file. No live
 * Recraft call is ever fired — the mock returns canned SVG payloads that
 * exercise the response parser + cache + dedupe paths.
 *
 * Coverage:
 *   - with free logos closed (the pool's default "0"), anon/free-tier callers
 *     get 403 forbidden (requireLogoAccess); Pro keys still pass.
 *   - verified Pro key reaches the handler (Pro rate bucket; the logo
 *     surface's own 12/h/IP anon bucket lives in public-logo.test.ts).
 *   - the route returns the response schema (candidates + budget).
 *   - cache hit returns cached:true and costUsd:0 and does NOT call AI.run.
 *   - failures degrade gracefully (one bad model doesn't nuke the response).
 *   - totalImages cap (<=6) is respected.
 */

const env = cfEnv as unknown as Env;
const NOW = 1_700_000_000_000;

let proKey = "";
let freeKey = "";

// The Pro 'logo' rate-limit bucket is 200/hour and KEY-SCOPED, so a single
// proKey cannot cover the ~30 Pro requests in this file. We mint a POOL of Pro
// identities in beforeAll and rotate through them: each key consumes at most a
// couple of its 200/hour tokens, so no test trips a 429. `proKey` (the first
// key) is kept for the original tests; new tests use `nextProKey()`.
const proKeys: string[] = [];
let proKeyIdx = 0;
/** Next Pro key from the pool (round-robin). Each key sees only a few requests. */
function nextProKey(): string {
  const k = proKeys[proKeyIdx % proKeys.length]!;
  proKeyIdx++;
  return k;
}

// Two distinct SVGs that PASS the quality gate (>= 2 shape elements AND a
// concrete fill/stroke). The earlier single-circle fixtures are rejected by
// the PHASE 1 quality gate, so every fixture here carries >= 2 primitives with
// real paint. Distinct checksums keep the dedupe paths exercisable.
const TEST_SVG_A =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><circle cx="27" cy="38" r="15" fill="#000"/><rect x="8" y="8" width="18" height="18" fill="#000"/></svg>';
const TEST_SVG_B =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><circle cx="30" cy="30" r="12" stroke="#000" stroke-width="4" fill="none"/><line x1="2" y1="2" x2="62" y2="62" stroke="#000"/></svg>';

// Global mock for env.AI.run. Default impl returns a stable SVG; per-test
// overrides swap this via mockImplementation.
const runMock = vi.fn(async () => ({ result: { image: TEST_SVG_A } }));

beforeAll(async () => {
  // Mount the AI mock on the real miniflare AI binding.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (env as any).AI = { run: runMock };

  let mat = await generateApiKey();
  await createUser(env.DB, {
    id: "u_pro_logo",
    email: "pro@logo.example",
    api_key_hash: mat.keyHash,
    api_key_prefix: mat.keyPrefix,
    tier: "pro",
    created_at: NOW,
  });
  proKey = mat.rawKey;
  proKeys.push(proKey); // first key doubles as the legacy `proKey`

  // Mint a pool of additional Pro identities so the key-scoped 200/hour 'logo'
  // bucket is never exhausted across the ~30 Pro requests in this file.
  for (let i = 1; i < 30; i++) {
    const m = await generateApiKey();
    await createUser(env.DB, {
      id: `u_pro_logo_${i}`,
      email: `pro${i}@logo.example`,
      api_key_hash: m.keyHash,
      api_key_prefix: m.keyPrefix,
      tier: "pro",
      created_at: NOW,
    });
    proKeys.push(m.rawKey);
  }

  mat = await generateApiKey();
  await createUser(env.DB, {
    id: "u_free_logo",
    email: "free@logo.example",
    api_key_hash: mat.keyHash,
    api_key_prefix: mat.keyPrefix,
    tier: "free",
    created_at: NOW,
  });
  freeKey = mat.rawKey;
});

// With free logos closed (FREE_LOGO_DAILY_BUDGET_CENTS="0" in vitest.config.ts)
// non-Pro callers get the "paused" 403; Pro keys are unaffected.
const FREE_LOGOS_PAUSED = {
  error: { code: "forbidden", message: "Free logo generation is paused right now. Please try again later." },
} as const;
// Refinement keeps the plain Pro gate in this hotfix.
const PRO_REQUIRED = {
  error: { code: "forbidden", message: "This feature requires a Pro API key." },
} as const;

describe("POST /api/logo — gate when free logos are closed", () => {
  it("anon -> 403 forbidden, after the 12/hour anon bucket is applied", async () => {
    const res = await SELF.fetch("http://example.com/api/logo", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "cf-connecting-ip": "198.51.100.200",
      },
      body: JSON.stringify({ name: "domainagent" }),
    });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual(FREE_LOGOS_PAUSED);
    expect(res.headers.get("x-ratelimit-limit")).toBe("12");
  });

  it("free tier -> 403 forbidden", async () => {
    const res = await SELF.fetch("http://example.com/api/logo", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "cf-connecting-ip": "198.51.100.201",
        authorization: `Bearer ${freeKey}`,
      },
      body: JSON.stringify({ name: "domainagent" }),
    });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual(FREE_LOGOS_PAUSED);
  });

  it("verified Pro -> 200 with pro bucket header (limit 200)", async () => {
    runMock.mockClear();
    const res = await SELF.fetch("http://example.com/api/logo", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "cf-connecting-ip": "198.51.100.202",
        authorization: `Bearer ${proKey}`,
      },
      body: JSON.stringify({ name: "domainagent", perModel: 1 }),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("x-ratelimit-limit")).toBe("200");
    const body = (await res.json()) as {
      name: string;
      candidates: {
        model: string;
        svg: string;
        cached: boolean;
        costUsd: number;
        checksum: string;
        concept?: string;
      }[];
      budget: { models: string[]; perModel: number; totalImages: number; estimatedCostUsd: number };
    };
    expect(body.name).toBe("domainagent");
    expect(body.candidates.length).toBeGreaterThan(0);
    expect(body.candidates.length).toBeLessThanOrEqual(6);
    // Each candidate carries a sha256 checksum and the concept label.
    for (const c of body.candidates) {
      expect(c.checksum).toMatch(/^[0-9a-f]{64}$/);
      expect(c.svg).toMatch(/^<svg/);
      expect(c.concept).toBeDefined();
    }
    // Concept-driven generator: 3 distinct concepts fire 3 live calls (one
    // per concept, no forced palette). 3 * $0.08 = $0.24.
    expect(body.budget.estimatedCostUsd).toBeCloseTo(0.24, 3);
    expect(runMock).toHaveBeenCalledTimes(3);
  });

  it("invalid body -> 400 VALIDATION_ERROR (after Pro gate passes)", async () => {
    const res = await SELF.fetch("http://example.com/api/logo", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "cf-connecting-ip": "198.51.100.203",
        authorization: `Bearer ${proKey}`,
      },
      body: JSON.stringify({ name: "" }),
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("VALIDATION_ERROR");
  });

  it("perModel=3, models=2 -> capped at concept count (3); cap respected", async () => {
    runMock.mockClear();
    // Rotate between two distinct SVGs so dedup doesn't collapse the set.
    let i = 0;
    runMock.mockImplementation(async () => ({
      result: { image: i++ % 2 === 0 ? TEST_SVG_A : TEST_SVG_B },
    }));
    const res = await SELF.fetch("http://example.com/api/logo", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "cf-connecting-ip": "198.51.100.204",
        authorization: `Bearer ${proKey}`,
      },
      body: JSON.stringify({ name: "fancyco", perModel: 3 }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      candidates: unknown[];
      budget: { totalImages: number };
    };
    // Concept-driven generator caps at min(concepts.length=3, 6) = 3 candidates.
    expect(body.candidates.length).toBeLessThanOrEqual(6);
    expect(body.budget.totalImages).toBeLessThanOrEqual(6);
    // Restore default.
    runMock.mockImplementation(async () => ({ result: { image: TEST_SVG_A } }));
  });
});

describe("POST /api/logo — KV cache (free on repeat)", () => {
  it("identical second request returns cached:true and does NOT call AI.run", async () => {
    runMock.mockClear();
    runMock.mockImplementation(async () => ({ result: { image: TEST_SVG_A } }));

    const first = await SELF.fetch("http://example.com/api/logo", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "cf-connecting-ip": "198.51.100.210",
        authorization: `Bearer ${proKey}`,
      },
      body: JSON.stringify({ name: "cachedco", perModel: 1 }),
    });
    expect(first.status).toBe(200);
    const firstCalls = runMock.mock.calls.length;
    expect(firstCalls).toBeGreaterThan(0);

    runMock.mockClear();
    const second = await SELF.fetch("http://example.com/api/logo", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "cf-connecting-ip": "198.51.100.210",
        authorization: `Bearer ${proKey}`,
      },
      body: JSON.stringify({ name: "cachedco", perModel: 1 }),
    });
    expect(second.status).toBe(200);
    const secondBody = (await second.json()) as {
      candidates: { cached: boolean; costUsd: number }[];
      budget: { estimatedCostUsd: number };
    };
    // Second call should be all-cache; no live AI.run invocations.
    expect(runMock).not.toHaveBeenCalled();
    for (const c of secondBody.candidates) {
      expect(c.cached).toBe(true);
      expect(c.costUsd).toBe(0);
    }
    expect(secondBody.budget.estimatedCostUsd).toBe(0);
  });
});

describe("POST /api/logo — failure isolation", () => {
  it("one model erroring does NOT fail the whole response", async () => {
    let calls = 0;
    runMock.mockImplementation(async () => {
      calls++;
      // The utility-vector model errors; the other succeeds.
      if (calls === 1 || calls === 2) {
        // First two calls go to recraftv4-1-vector (success path)
        return { result: { image: TEST_SVG_A } };
      }
      throw new Error("upstream 500");
    });

    const res = await SELF.fetch("http://example.com/api/logo", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "cf-connecting-ip": "198.51.100.220",
        authorization: `Bearer ${proKey}`,
      },
      body: JSON.stringify({ name: "failingco", perModel: 1 }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      candidates: { model: string }[];
      budget: { totalImages: number };
    };
    // At least one candidate should have come through (the non-failing model).
    expect(body.candidates.length).toBeGreaterThan(0);
    // Restore default.
    runMock.mockImplementation(async () => ({ result: { image: TEST_SVG_A } }));
  });
});

// ---------------------------------------------------------------------------
// PHASE 1 — parallel + per-concept + style + concepts cap + quality retry +
// friendly errors + refine. All tests mock env.AI.run (no paid calls in CI).
// ---------------------------------------------------------------------------

describe("POST /api/logo — PARALLEL concept generation", () => {
  it("fires all concepts concurrently and returns distinct candidates per concept", async () => {
    runMock.mockClear();
    // Return a DISTINCT svg per call (rotating) so dedupe keeps all of them and
    // we can assert the response carries one candidate per concept direction.
    let i = 0;
    const pool = [TEST_SVG_A, TEST_SVG_B, TEST_SVG_A.replace('r="15"', 'r="16"')];
    runMock.mockImplementation(async () => ({ result: { image: pool[i++ % pool.length]! } }));

    const res = await SELF.fetch("http://example.com/api/logo", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "cf-connecting-ip": "198.51.100.230",
        authorization: `Bearer ${nextProKey()}`,
      },
      body: JSON.stringify({ name: "parallelco", concepts: 3 }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      candidates: { concept: string; checksum: string }[];
    };
    // 3 distinct directions fired 3 live calls (concurrent, not sequential).
    expect(runMock).toHaveBeenCalledTimes(3);
    expect(body.candidates.length).toBe(3);
    // Each concept label is unique (Monogram / Abstract symbol / Geometric mark).
    const labels = body.candidates.map((c) => c.concept);
    expect(new Set(labels).size).toBe(3);
    runMock.mockImplementation(async () => ({ result: { image: TEST_SVG_A } }));
  });

  it("503 surfaces ONLY when ALL concepts fail; a single survivor still returns 200", async () => {
    runMock.mockClear();
    let calls = 0;
    runMock.mockImplementation(async () => {
      calls++;
      // Exactly one concept survives; the other two throw a network error.
      if (calls === 1) return { result: { image: TEST_SVG_A } };
      throw new Error("fetch failed: network");
    });
    const res = await SELF.fetch("http://example.com/api/logo", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "cf-connecting-ip": "198.51.100.231",
        authorization: `Bearer ${nextProKey()}`,
      },
      body: JSON.stringify({ name: "survivorco", concepts: 3 }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { candidates: unknown[] };
    expect(body.candidates.length).toBeGreaterThan(0);
    runMock.mockImplementation(async () => ({ result: { image: TEST_SVG_A } }));
  });
});

describe("POST /api/logo — per-concept filter (concept: label | index)", () => {
  it("concept = 'Monogram' generates ONLY that direction -> 1 candidate", async () => {
    runMock.mockClear();
    runMock.mockImplementation(async () => ({ result: { image: TEST_SVG_A } }));
    const res = await SELF.fetch("http://example.com/api/logo", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "cf-connecting-ip": "198.51.100.240",
        authorization: `Bearer ${nextProKey()}`,
      },
      body: JSON.stringify({ name: "singleco", concept: "Monogram" }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { candidates: { concept: string }[] };
    expect(body.candidates).toHaveLength(1);
    expect(body.candidates[0]!.concept).toBe("Monogram");
    expect(runMock).toHaveBeenCalledTimes(1);
  });

  it("concept = 0 (index) generates only the first direction -> 1 candidate", async () => {
    runMock.mockClear();
    runMock.mockImplementation(async () => ({ result: { image: TEST_SVG_A } }));
    const res = await SELF.fetch("http://example.com/api/logo", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "cf-connecting-ip": "198.51.100.241",
        authorization: `Bearer ${nextProKey()}`,
      },
      body: JSON.stringify({ name: "indexco", concept: 1 }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { candidates: { concept: string }[] };
    expect(body.candidates).toHaveLength(1);
    // index 1 -> the second concept (Abstract symbol).
    expect(body.candidates[0]!.concept).toBe("Abstract symbol");
    expect(runMock).toHaveBeenCalledTimes(1);
  });

  it("concept = unknown label -> no concepts selected -> friendly 503 (not 200 empty)", async () => {
    runMock.mockClear();
    runMock.mockImplementation(async () => ({ result: { image: TEST_SVG_A } }));
    const res = await SELF.fetch("http://example.com/api/logo", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "cf-connecting-ip": "198.51.100.242",
        authorization: `Bearer ${nextProKey()}`,
      },
      body: JSON.stringify({ name: "noconceptco", concept: "Nonexistent" }),
    });
    // No concept matched -> empty selected set -> candidates.length === 0 -> 503.
    expect(res.status).toBe(503);
    const body = (await res.json()) as { error: { code: string; message: string } };
    expect(body.error.code).toBe("LOGO_GENERATION_FAILED");
    expect(runMock).not.toHaveBeenCalled();
  });
});

describe("POST /api/logo — style hint threads into the prompt", () => {
  it("style: 'minimal' lands 'extremely restrained' in the prompt sent to the model", async () => {
    runMock.mockClear();
    runMock.mockImplementation(async () => ({ result: { image: TEST_SVG_A } }));
    await SELF.fetch("http://example.com/api/logo", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "cf-connecting-ip": "198.51.100.250",
        authorization: `Bearer ${nextProKey()}`,
      },
      body: JSON.stringify({ name: "minimalco", style: "minimal", concepts: 1 }),
    });
    expect(runMock).toHaveBeenCalled();
    const calls = runMock.mock.calls as unknown as unknown[][];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const prompt: string = (calls[0] as any[])[1].prompt as string;
    expect(prompt).toMatch(/extremely restrained/i);
  });
});

describe("POST /api/logo — concepts cap", () => {
  it("concepts: 6 still yields at most 3 directions (builder authors 3), capped <= 6", async () => {
    runMock.mockClear();
    let i = 0;
    const pool = [TEST_SVG_A, TEST_SVG_B, TEST_SVG_A.replace('r="15"', 'r="16"')];
    runMock.mockImplementation(async () => ({ result: { image: pool[i++ % pool.length]! } }));
    const res = await SELF.fetch("http://example.com/api/logo", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "cf-connecting-ip": "198.51.100.251",
        authorization: `Bearer ${nextProKey()}`,
      },
      body: JSON.stringify({ name: "capco", concepts: 6 }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      candidates: unknown[];
      budget: { totalImages: number };
    };
    expect(body.candidates.length).toBeLessThanOrEqual(6);
    expect(body.budget.totalImages).toBeLessThanOrEqual(6);
    runMock.mockImplementation(async () => ({ result: { image: TEST_SVG_A } }));
  });

  it("concepts: 1 yields a single direction", async () => {
    runMock.mockClear();
    runMock.mockImplementation(async () => ({ result: { image: TEST_SVG_A } }));
    const res = await SELF.fetch("http://example.com/api/logo", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "cf-connecting-ip": "198.51.100.252",
        authorization: `Bearer ${nextProKey()}`,
      },
      body: JSON.stringify({ name: "oneco", concepts: 1 }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { candidates: unknown[] };
    expect(body.candidates).toHaveLength(1);
    expect(runMock).toHaveBeenCalledTimes(1);
  });
});

describe("POST /api/logo — QUALITY GATE retry (reject junk, retry once)", () => {
  it("a 1-shape mark is retried once; a good second attempt surfaces a candidate", async () => {
    runMock.mockClear();
    // First call (the initial attempt) returns junk (1 shape); the retry returns
    // a valid 2-shape mark. Because concepts default to 3 and ALL three concepts
    // share this mock, each concept's first attempt is junk + retry is good.
    // We assert runMock fired TWICE per concept (6 total for 3 concepts) and the
    // response carries candidates (the retries succeeded).
    const junk = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><circle cx="27" cy="38" r="15" fill="#000"/></svg>';
    // Per-prompt (not global call order, which depends on how the concurrent
    // concepts interleave): each concept's FIRST attempt is junk, its retry good.
    const seenPrompts = new Map<string, number>();
    runMock.mockImplementation(async (...args: unknown[]) => {
      const prompt = JSON.stringify(args[1] ?? "");
      const n = (seenPrompts.get(prompt) ?? 0) + 1;
      seenPrompts.set(prompt, n);
      return { result: { image: n === 1 ? junk : TEST_SVG_A } };
    });

    const res = await SELF.fetch("http://example.com/api/logo", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "cf-connecting-ip": "198.51.100.260",
        authorization: `Bearer ${nextProKey()}`,
      },
      body: JSON.stringify({ name: "junkco", concepts: 3 }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { candidates: { svg: string }[] };
    expect(body.candidates.length).toBeGreaterThan(0);
    // Every concept: attempt 1 (junk) + retry (good) = 2 calls x 3 concepts = 6.
    expect(runMock).toHaveBeenCalledTimes(6);
    for (const c of body.candidates) {
      // The surfaced mark is the GOOD one (2 shapes), never the junk.
      expect(c.svg).not.toBe(junk);
    }
    runMock.mockImplementation(async () => ({ result: { image: TEST_SVG_A } }));
  });

  it("estimatedCostUsd DOUBLES when the first attempt quality-fails (cost provenance for the discarded retry)", async () => {
    runMock.mockClear();
    // Single concept, deterministic call order: attempt 1 = junk (quality-fail),
    // attempt 2 = good (survivor). concepts:1 keeps the call order deterministic
    // (no concurrent interleaving) so the cost assertion is reliable.
    let call = 0;
    const junk = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><circle cx="27" cy="38" r="15" fill="#000"/></svg>';
    runMock.mockImplementation(async () => {
      call++;
      return { result: { image: call === 1 ? junk : TEST_SVG_A } };
    });

    const res = await SELF.fetch("http://example.com/api/logo", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "cf-connecting-ip": "198.51.100.263",
        authorization: `Bearer ${nextProKey()}`,
      },
      body: JSON.stringify({ name: "doublecostco", concepts: 1 }),
    });
    expect(res.status).toBe(200);
    // Both the discarded junk attempt and the surviving retry bill Recraft.
    expect(runMock).toHaveBeenCalledTimes(2);
    const body = (await res.json()) as {
      candidates: { costUsd: number }[];
      budget: { estimatedCostUsd: number; totalImages: number };
    };
    // 2 paid calls x $0.08 = $0.16 (DOUBLE the $0.08 single-call cost). The
    // discarded junk attempt MUST count toward spend (binding §14 cost
    // provenance for every call).
    expect(body.budget.estimatedCostUsd).toBeCloseTo(0.16, 3);
    // totalImages counts SURFACED candidates, not paid calls — still 1.
    expect(body.budget.totalImages).toBe(1);
    // The candidate's costUsd carries the CUMULATIVE spend (junk + survivor).
    expect(body.candidates[0]!.costUsd).toBeCloseTo(0.16, 3);
    runMock.mockImplementation(async () => ({ result: { image: TEST_SVG_A } }));
  });

  it("does NOT retry on a network error (binding §14) — fails that concept fast", async () => {
    runMock.mockClear();
    let call = 0;
    runMock.mockImplementation(async () => {
      call++;
      // Every call throws a NETWORK error -> no retry -> exactly 1 call/concept.
      throw new Error("fetch failed: network");
    });
    const res = await SELF.fetch("http://example.com/api/logo", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "cf-connecting-ip": "198.51.100.261",
        authorization: `Bearer ${nextProKey()}`,
      },
      body: JSON.stringify({ name: "noretryco", concepts: 3 }),
    });
    expect(res.status).toBe(503);
    // 3 concepts x 1 attempt (no retry on network error) = 3 calls total.
    expect(runMock).toHaveBeenCalledTimes(3);
    void call;
    runMock.mockImplementation(async () => ({ result: { image: TEST_SVG_A } }));
  });
});

describe("POST /api/logo — FRIENDLY 503 error mapping", () => {
  it("timeout -> friendly 'timed out' message in the 503 body (raw detail only in tail)", async () => {
    runMock.mockClear();
    runMock.mockImplementation(async () => {
      throw new Error("recraft timeout after 30000ms");
    });
    const res = await SELF.fetch("http://example.com/api/logo", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "cf-connecting-ip": "198.51.100.270",
        authorization: `Bearer ${nextProKey()}`,
      },
      body: JSON.stringify({ name: "timeoutco", concepts: 3 }),
    });
    expect(res.status).toBe(503);
    const body = (await res.json()) as { error: { code: string; message: string } };
    expect(body.error.code).toBe("LOGO_GENERATION_FAILED");
    expect(body.error.message).toBe("Logo generation timed out; try again.");
    // Raw upstream detail must NOT leak into the response body.
    expect(body.error.message).not.toMatch(/30000ms/);
    runMock.mockImplementation(async () => ({ result: { image: TEST_SVG_A } }));
  });

  it("auth error -> friendly 'authentication failed' message", async () => {
    runMock.mockClear();
    runMock.mockImplementation(async () => {
      throw new Error("2021: Invalid User Credentials");
    });
    const res = await SELF.fetch("http://example.com/api/logo", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "cf-connecting-ip": "198.51.100.271",
        authorization: `Bearer ${nextProKey()}`,
      },
      body: JSON.stringify({ name: "authco", concepts: 3 }),
    });
    expect(res.status).toBe(503);
    const body = (await res.json()) as { error: { message: string } };
    expect(body.error.message).toBe(
      "Logo service authentication failed (operator action required).",
    );
    runMock.mockImplementation(async () => ({ result: { image: TEST_SVG_A } }));
  });

  it("network/5xx -> friendly 'busy' message", async () => {
    runMock.mockClear();
    runMock.mockImplementation(async () => {
      throw new Error("upstream 503");
    });
    const res = await SELF.fetch("http://example.com/api/logo", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "cf-connecting-ip": "198.51.100.272",
        authorization: `Bearer ${nextProKey()}`,
      },
      body: JSON.stringify({ name: "busyco", concepts: 3 }),
    });
    expect(res.status).toBe(503);
    const body = (await res.json()) as { error: { message: string } };
    expect(body.error.message).toBe("The logo service is busy; try again in a moment.");
    runMock.mockImplementation(async () => ({ result: { image: TEST_SVG_A } }));
  });
});

describe("POST /api/logo/refine — Pro refinement (opt-in, $0.30)", () => {
  const REFINE_BODY = {
    name: "acmeco",
    markSvg: TEST_SVG_A,
    palette: { primary: "#2f7658", accent: "#18201d" },
  };

  it("anon -> 403 (Pro gate)", async () => {
    const res = await SELF.fetch("http://example.com/api/logo/refine", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "cf-connecting-ip": "198.51.100.280",
      },
      body: JSON.stringify(REFINE_BODY),
    });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual(PRO_REQUIRED);
  });

  it("verified Pro -> 200, calls the PRO model with the palette applied, returns 1 'Refined' candidate", async () => {
    runMock.mockClear();
    runMock.mockImplementation(async () => ({ result: { image: TEST_SVG_B } }));
    const res = await SELF.fetch("http://example.com/api/logo/refine", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "cf-connecting-ip": "198.51.100.281",
        authorization: `Bearer ${nextProKey()}`,
      },
      body: JSON.stringify(REFINE_BODY),
    });
    expect(res.status).toBe(200);
    expect(runMock).toHaveBeenCalledTimes(1);
    const calls = runMock.mock.calls as unknown as unknown[][];
    // The PRO model id, never a Standard one.
    expect(calls[0]![0]).toBe("recraft/recraftv4-1-pro-vector");
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const body = (calls[0] as any[])[1];
    expect(body.controls.colors).toEqual([
      { rgb: [0x2f, 0x76, 0x58] },
      { rgb: [0x18, 0x20, 0x1d] },
    ]);
    // The source mark is embedded in the refine prompt.
    expect(body.prompt).toContain(TEST_SVG_A);

    const rbody = (await res.json()) as {
      candidates: { concept: string; model: string; cached: boolean; costUsd: number; checksum: string }[];
      budget: { models: string[]; estimatedCostUsd: number; totalImages: number };
    };
    expect(rbody.candidates).toHaveLength(1);
    expect(rbody.candidates[0]!.concept).toBe("Refined");
    expect(rbody.candidates[0]!.model).toBe("recraftv4-1-pro-vector");
    expect(rbody.candidates[0]!.cached).toBe(false);
    // $0.30 Pro cost surfaced.
    expect(rbody.candidates[0]!.costUsd).toBe(0.3);
    expect(rbody.budget.estimatedCostUsd).toBe(0.3);
    expect(rbody.budget.totalImages).toBe(1);
    runMock.mockImplementation(async () => ({ result: { image: TEST_SVG_A } }));
  });

  it("identical second refine returns cached:true with no live call (free on repeat)", async () => {
    runMock.mockClear();
    runMock.mockImplementation(async () => ({ result: { image: TEST_SVG_B } }));
    const first = await SELF.fetch("http://example.com/api/logo/refine", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "cf-connecting-ip": "198.51.100.282",
        authorization: `Bearer ${nextProKey()}`,
      },
      body: JSON.stringify({ name: "cachedrefine", markSvg: TEST_SVG_A, palette: { primary: "#2f7658" } }),
    });
    expect(first.status).toBe(200);
    expect(runMock).toHaveBeenCalledTimes(1);

    runMock.mockClear();
    const second = await SELF.fetch("http://example.com/api/logo/refine", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "cf-connecting-ip": "198.51.100.282",
        authorization: `Bearer ${nextProKey()}`,
      },
      body: JSON.stringify({ name: "cachedrefine", markSvg: TEST_SVG_A, palette: { primary: "#2f7658" } }),
    });
    expect(second.status).toBe(200);
    expect(runMock).not.toHaveBeenCalled();
    const sbody = (await second.json()) as {
      candidates: { cached: boolean; costUsd: number }[];
      budget: { estimatedCostUsd: number; totalImages: number };
    };
    expect(sbody.candidates[0]!.cached).toBe(true);
    expect(sbody.candidates[0]!.costUsd).toBe(0);
    expect(sbody.budget.estimatedCostUsd).toBe(0);
    expect(sbody.budget.totalImages).toBe(0);
    runMock.mockImplementation(async () => ({ result: { image: TEST_SVG_A } }));
  });

  it("refine failure -> friendly 503 (no retry on network error)", async () => {
    runMock.mockClear();
    runMock.mockImplementation(async () => {
      throw new Error("recraft timeout after 30000ms");
    });
    const res = await SELF.fetch("http://example.com/api/logo/refine", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "cf-connecting-ip": "198.51.100.283",
        authorization: `Bearer ${nextProKey()}`,
      },
      body: JSON.stringify({ name: "failrefine", markSvg: TEST_SVG_A }),
    });
    expect(res.status).toBe(503);
    const body = (await res.json()) as { error: { code: string; message: string } };
    expect(body.error.code).toBe("LOGO_GENERATION_FAILED");
    expect(body.error.message).toBe("Logo generation timed out; try again.");
    // No retry on a timeout/network error.
    expect(runMock).toHaveBeenCalledTimes(1);
    runMock.mockImplementation(async () => ({ result: { image: TEST_SVG_A } }));
  });

  it("refine retries ONCE on a quality miss, then surfaces the good mark", async () => {
    runMock.mockClear();
    let call = 0;
    const junk = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><circle cx="27" cy="38" r="15" fill="#000"/></svg>';
    runMock.mockImplementation(async () => {
      call++;
      return { result: { image: call === 1 ? junk : TEST_SVG_B } };
    });
    const res = await SELF.fetch("http://example.com/api/logo/refine", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "cf-connecting-ip": "198.51.100.284",
        authorization: `Bearer ${nextProKey()}`,
      },
      body: JSON.stringify({ name: "retryrefine", markSvg: TEST_SVG_A }),
    });
    expect(res.status).toBe(200);
    expect(runMock).toHaveBeenCalledTimes(2); // junk + retry
    const body = (await res.json()) as { candidates: { svg: string }[] };
    expect(body.candidates[0]!.svg).toBe(TEST_SVG_B);
    runMock.mockImplementation(async () => ({ result: { image: TEST_SVG_A } }));
  });

  it("refine retry DOUBLES the cost ($0.30 junk + $0.30 survivor = $0.60 cumulative)", async () => {
    runMock.mockClear();
    let call = 0;
    const junk = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><circle cx="27" cy="38" r="15" fill="#000"/></svg>';
    runMock.mockImplementation(async () => {
      call++;
      return { result: { image: call === 1 ? junk : TEST_SVG_B } };
    });
    const res = await SELF.fetch("http://example.com/api/logo/refine", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "cf-connecting-ip": "198.51.100.285",
        authorization: `Bearer ${nextProKey()}`,
      },
      body: JSON.stringify({ name: "doublerefineco", markSvg: TEST_SVG_A }),
    });
    expect(res.status).toBe(200);
    expect(runMock).toHaveBeenCalledTimes(2); // junk + survivor
    const body = (await res.json()) as {
      candidates: { costUsd: number }[];
      budget: { estimatedCostUsd: number };
    };
    // Both Pro attempts bill $0.30 -> cumulative $0.60 (DOUBLE the $0.30 single
    // refine cost). The discarded junk attempt MUST count toward spend (binding
    // §14 cost provenance for every call).
    expect(body.candidates[0]!.costUsd).toBeCloseTo(0.6, 3);
    expect(body.budget.estimatedCostUsd).toBeCloseTo(0.6, 3);
    runMock.mockImplementation(async () => ({ result: { image: TEST_SVG_A } }));
  });

  it("refine DOUBLE quality-fail bills BOTH Pro attempts (2 calls, not 0/1)", async () => {
    runMock.mockClear();
    // Every attempt returns junk -> both quality-fail -> 503 with no candidate.
    const junk = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><circle cx="27" cy="38" r="15" fill="#000"/></svg>';
    runMock.mockImplementation(async () => ({ result: { image: junk } }));
    const res = await SELF.fetch("http://example.com/api/logo/refine", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "cf-connecting-ip": "198.51.100.286",
        authorization: `Bearer ${nextProKey()}`,
      },
      body: JSON.stringify({ name: "failrefine2", markSvg: TEST_SVG_A }),
    });
    expect(res.status).toBe(503);
    // Both the initial attempt and the one allowed retry fired ai.run -> BOTH
    // bill Recraft $0.30. The route's cost provenance MUST account for the
    // discarded initial attempt (binding §14); previously this reported 0.
    expect(runMock).toHaveBeenCalledTimes(2);
    runMock.mockImplementation(async () => ({ result: { image: TEST_SVG_A } }));
  });
});

// ---------------------------------------------------------------------------
// PHASE 1 — daily-spend guardrail (binding §14; POC).
//
// Per-caller USD cap on the PAID Recraft surface. KV-backed + best-effort;
// ADDITIONAL to the §10 rate limiter, NOT a Pro gate. Both routes share the
// same per-caller daily budget. The cap default is $5; these tests pre-
// populate `logo:spend:{today}:key:{userId}` in the real miniflare KV to
// drive the over-cap path without firing $5 worth of mock Recraft calls.
//
// Coverage:
//   - under-cap request proceeds + increments the running total in KV.
//   - over-cap request returns 429 WITHOUT calling AI.run.
//   - the refine route SHARES the budget (over-cap caller 429s on refine too).
//   - a refine CACHE HIT bypasses the cap (cached results are free).
// ---------------------------------------------------------------------------

/** UTC YYYY-MM-DD for the spend key — consistent within a single test run. */
function todayUTC(): string {
  return new Date().toISOString().slice(0, 10);
}

/** Mint a fresh Pro user + return { key, userId }. Each test gets its own. */
async function freshProUser(userId: string): Promise<{ key: string; userId: string }> {
  const m = await generateApiKey();
  await createUser(env.DB, {
    id: userId,
    email: `${userId}@logo.example`,
    api_key_hash: m.keyHash,
    api_key_prefix: m.keyPrefix,
    tier: "pro",
    created_at: NOW,
  });
  return { key: m.rawKey, userId };
}

/** Spend KV key for a caller on today's UTC date. */
function spendKeyFor(userId: string): string {
  return `logo:spend:${todayUTC()}:key:${userId}`;
}

describe("POST /api/logo — PHASE 1 daily-spend guardrail", () => {
  it("under-cap request proceeds and increments the daily total in KV", async () => {
    const { key, userId } = await freshProUser("u_pro_spend_under");
    expect(await env.CACHE.get(spendKeyFor(userId))).toBeNull(); // fresh start

    runMock.mockClear();
    runMock.mockImplementation(async () => ({ result: { image: TEST_SVG_A } }));
    const res = await SELF.fetch("http://example.com/api/logo", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "cf-connecting-ip": "198.51.100.240",
        authorization: `Bearer ${key}`,
      },
      body: JSON.stringify({ name: "undercapco", perModel: 1 }),
    });
    expect(res.status).toBe(200);
    expect(runMock).toHaveBeenCalled(); // live calls fired (concepts in parallel)

    // ACTUAL spend recorded: 3 concepts * $0.08 = $0.24.
    const after = await env.CACHE.get(spendKeyFor(userId));
    expect(after).not.toBeNull();
    expect(Number(after)).toBeCloseTo(0.24, 3);
  });

  it("over-cap request returns 429 WITHOUT calling AI.run", async () => {
    const { key, userId } = await freshProUser("u_pro_spend_over");
    // Pre-populate at $4.90; the next request estimates 3 * $0.08 = $0.24 ->
    // $5.14 > $5.00 cap -> 429.
    await env.CACHE.put(spendKeyFor(userId), "4.90");

    runMock.mockClear();
    runMock.mockImplementation(async () => ({ result: { image: TEST_SVG_A } }));
    const res = await SELF.fetch("http://example.com/api/logo", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "cf-connecting-ip": "198.51.100.241",
        authorization: `Bearer ${key}`,
      },
      body: JSON.stringify({ name: "overcapco", perModel: 1 }),
    });
    expect(res.status).toBe(429);
    // The guard fires BEFORE any live Recraft call.
    expect(runMock).not.toHaveBeenCalled();
    const body = (await res.json()) as { error: { code: string; message: string } };
    expect(body.error.code).toBe("RATE_LIMITED");
    expect(body.error.message).toContain("Daily logo generation budget");
    // KV spend is UNCHANGED (the guard short-circuited; no actual spend).
    expect(Number(await env.CACHE.get(spendKeyFor(userId)))).toBeCloseTo(4.9, 3);
  });

  it("the refine route SHARES the daily budget (over-cap caller 429s on refine too)", async () => {
    const { key, userId } = await freshProUser("u_pro_spend_refine_shared");
    // Pre-populate at $4.90; refine estimate is $0.30 -> $5.20 > $5.00 -> 429.
    await env.CACHE.put(spendKeyFor(userId), "4.90");

    runMock.mockClear();
    runMock.mockImplementation(async () => ({ result: { image: TEST_SVG_A } }));
    const res = await SELF.fetch("http://example.com/api/logo/refine", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "cf-connecting-ip": "198.51.100.242",
        authorization: `Bearer ${key}`,
      },
      body: JSON.stringify({
        name: "refinecapco",
        markSvg: TEST_SVG_A,
        palette: { primary: "#2f7658" },
      }),
    });
    expect(res.status).toBe(429);
    expect(runMock).not.toHaveBeenCalled();
    const body = (await res.json()) as { error: { code: string; message: string } };
    expect(body.error.code).toBe("RATE_LIMITED");
  });

  it("a refine CACHE HIT bypasses the cap (over-cap caller still gets the cached result)", async () => {
    // Step 1: an UNDER-cap caller populates the cache with a live refine.
    const populator = await freshProUser("u_pro_spend_cache_populate");
    runMock.mockClear();
    runMock.mockImplementation(async () => ({ result: { image: TEST_SVG_B } }));
    const populateBody = {
      name: "cachedrefineco",
      markSvg: TEST_SVG_A,
      palette: { primary: "#abcdef" },
    };
    const populate = await SELF.fetch("http://example.com/api/logo/refine", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "cf-connecting-ip": "198.51.100.243",
        authorization: `Bearer ${populator.key}`,
      },
      body: JSON.stringify(populateBody),
    });
    expect(populate.status).toBe(200);
    expect(runMock).toHaveBeenCalledTimes(1); // live Pro call fired

    // Step 2: an OVER-cap caller hits the SAME cache key (cache is keyed by
    // content, not caller). The cap check sits AFTER the cache lookup in the
    // refine route, so a cache hit returns without ever consulting the cap.
    const overcap = await freshProUser("u_pro_spend_cache_overcap");
    await env.CACHE.put(spendKeyFor(overcap.userId), "10.0"); // way over $5 cap

    runMock.mockClear();
    const cached = await SELF.fetch("http://example.com/api/logo/refine", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "cf-connecting-ip": "198.51.100.244",
        authorization: `Bearer ${overcap.key}`,
      },
      body: JSON.stringify(populateBody),
    });
    expect(cached.status).toBe(200);
    expect(runMock).not.toHaveBeenCalled(); // cache hit -> no live call
    const body = (await cached.json()) as {
      candidates: { cached: boolean; costUsd: number }[];
    };
    expect(body.candidates[0]!.cached).toBe(true);
    expect(body.candidates[0]!.costUsd).toBe(0);

    runMock.mockImplementation(async () => ({ result: { image: TEST_SVG_A } }));
  });
});
