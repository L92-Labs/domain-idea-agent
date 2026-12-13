import { describe, expect, it } from "vitest";
// wrangler.jsonc has comments, so read it raw (same pattern as compat-date.test.ts).
import wranglerJsoncRaw from "../wrangler.jsonc?raw";
import { freeLogoBudgetCents, freeLogosOpen } from "../src/middleware/requirePro.ts";

// vitest.config.ts overrides the var to "0" for the rest of the suite, so this
// test pins the SHIPPED value: a typo like "1,000" or "10" in wrangler.jsonc
// would silently close free logos in prod while every other test stays green.
const VAR_PATTERN = /"FREE_LOGO_DAILY_BUDGET_CENTS"\s*:\s*"([^"]*)"/;

describe("deployed free-logo config", () => {
  it("wrangler.jsonc ships an open $10/day free logo budget", () => {
    const match = wranglerJsoncRaw.match(VAR_PATTERN);
    expect(match, "wrangler.jsonc must declare FREE_LOGO_DAILY_BUDGET_CENTS as a string var").not.toBeNull();
    const shipped = match![1];
    expect(freeLogoBudgetCents({ FREE_LOGO_DAILY_BUDGET_CENTS: shipped })).toBe(1000);
    expect(freeLogosOpen({ FREE_LOGO_DAILY_BUDGET_CENTS: shipped })).toBe(true);
  });

  it("wrangler.jsonc no longer ships the expired beta var", () => {
    expect(wranglerJsoncRaw).not.toMatch(/PUBLIC_LOGOS_UNTIL/);
  });
});
