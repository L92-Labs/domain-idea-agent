import { env as cfEnv } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import { app } from "../src/app.ts";
import type { Env } from "../src/index.ts";

// Separate file => fresh `public-logo-daily-budget` DO storage.
const svg =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><circle cx="27" cy="38" r="15" fill="#000"/><rect x="8" y="8" width="18" height="18" fill="#000"/></svg>';

function free(name: string, concepts: number, env: Env) {
  return app.request("https://example.com/api/logo", {
    method: "POST",
    headers: { "content-type": "application/json", "cf-connecting-ip": crypto.randomUUID() },
    body: JSON.stringify({ name, concepts }),
  }, env);
}

describe("free budget: cache-first and settled to real spend", () => {
  it("cached repeats need no reservation even when the budget is exactly used", async () => {
    let n = 0;
    const run = vi.fn(async () => ({ result: { image: svg.replace('r="15"', `r="${(n++ % 30) + 5}"`) } }));
    const env: Env = { ...(cfEnv as unknown as Env), FREE_LOGO_DAILY_BUDGET_CENTS: "48", AI: { run } as unknown as Ai };
    // First request reserves 48c (3 concepts) and settles to 24c (single attempts).
    expect((await free("ExactCap", 3, env)).status).toBe(200);
    // Identical repeats are all cache hits: no reservation, so they still 200.
    for (let i = 0; i < 3; i++) expect((await free("ExactCap", 3, env)).status).toBe(200);
    expect(run).toHaveBeenCalledTimes(3);
  });

  it("single-attempt free concepts settle to 8c, so the shared budget serves real spend", async () => {
    let n = 0;
    const run = vi.fn(async () => ({ result: { image: svg.replace('r="15"', `r="${(n++ % 40) + 45}"`) } }));
    // 1000c total; 24c already settled by the previous test in this file.
    const env: Env = { ...(cfEnv as unknown as Env), FREE_LOGO_DAILY_BUDGET_CENTS: "1000", AI: { run } as unknown as Ai };
    let ok = 0;
    for (let i = 0; i < 130; i++) {
      if ((await free(`Settle${i}`, 1, env)).status === 200) ok += 1;
    }
    // (1000 - 24) / 8 = 122 single-concept requests fit (minus the last 16c
    // reservation headroom); without settling only ~61 would.
    expect(ok).toBeGreaterThanOrEqual(120);
  }, 120_000);
});
