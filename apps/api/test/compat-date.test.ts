import { describe, expect, it } from "vitest";
// `?raw` imports the file as a string without JSON parsing — wrangler.jsonc has
// comments, so a plain JSON import fails to parse. We strip comments below.
import wranglerJsoncRaw from "../wrangler.jsonc?raw";

/**
 * M1.10 (2) config-consistency guard for the miniflare compatibility date.
 *
 * Background: @cloudflare/vitest-pool-workers 0.8.x bundled a workerd whose
 * latest supported date was 2025-09-06, so every test run silently logged
 *   [mf:warn] ... Falling back to "2025-09-06" ...
 * and ran tests against an OLDER runtime than production (2026-07-01).
 * Upgrading to 0.18.x (miniflare 4.20260714.0) made workerd natively support
 * 2026-07-01 and silenced the warning.
 *
 * This test pins the wrangler.jsonc side of the contract: `compatibility_date`
 * must equal the date also set as `miniflare.compatibilityDate` in
 * vitest.config.ts (the constant below). If they drift (one bumped, the other
 * not) tests would run at a different date than the deployed Worker.
 *
 * It does NOT by itself prove that workerd supports the date — that runtime
 * assertion is enforced in CI, where the `pnpm test` step fails if the string
 * "Falling back to" appears in the vitest log (see .github/workflows/ci.yml).
 * The combination (wrangler date pinned here + warning-absent in CI) covers
 * both static drift and runtime regressions. An in-process runtime assertion
 * was attempted but is not feasible: spawning `vitest` from inside the
 * cloudflare pool segfaults (workerd cannot host another workerd).
 */
const EXPECTED_COMPAT_DATE = "2026-07-01";

// Match `"compatibility_date": "YYYY-MM-DD"` allowing for the leading
// whitespace/quotes variant present in wrangler.jsonc.
const COMPAT_DATE_PATTERN = /"compatibility_date"\s*:\s*"(\d{4}-\d{2}-\d{2})"/;

describe("miniflare compatibility date (M1.10)", () => {
  it("wrangler.jsonc compatibility_date matches the pinned test date", () => {
    const match = wranglerJsoncRaw.match(COMPAT_DATE_PATTERN);
    expect(match, "wrangler.jsonc must declare compatibility_date").not.toBeNull();
    const declared = match![1];
    expect(declared).toBe(EXPECTED_COMPAT_DATE);
  });
});
