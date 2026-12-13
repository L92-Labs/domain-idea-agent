import { defineConfig } from "vitest/config";
import { cloudflareTest } from "@cloudflare/vitest-pool-workers";

// Vitest config for @cloudflare/vitest-pool-workers (M1.10).
//
// Two goals, both load-bearing for M1 acceptance:
//
//   1. Run tests at the EXACT declared runtime (compatibility_date 2026-07-01
//      from wrangler.jsonc). Earlier @cloudflare/vitest-pool-workers (0.8.x)
//      bundled a workerd whose latest supported date was 2025-09-06, so
//      miniflare logged a "Falling back to 2025-09-06" warning on every run —
//      i.e. tests were silently exercised against an OLDER runtime than
//      production. Upgrading to 0.18.x ships miniflare 4.20260714.0, whose
//      workerd supports 2026-07-01, so the warning is gone.
//
//   2. Make the date EXPLICIT in this file (not inferred from wrangler.jsonc).
//      The `compatibilityDate` field is the single place a human looks to
//      confirm tests aren't running against a stale runtime. A regression test
//      in test/compat-date.test.ts fails if the warning reappears.
//
// API note: as of @cloudflare/vitest-pool-workers 0.13 (vitest 4) the config
// helper changed shape. `defineWorkersConfig` was removed; the entry point is
// now the `cloudflareTest` Vite plugin, which internally wires the cloudflare
// pool AND virtualizes the `cloudflare:test` module that integration tests
// (`import { SELF } from "cloudflare:test"`) rely on. wrangler.jsonc stays
// the source of truth for KV/D1/DO/AI bindings; only the compat date + the
// AVAILABILITY_PROVIDER override (tests use the cheap "rdap" provider so they
// don't need real Registrar credentials) are pinned here.
export default defineConfig({
  plugins: [
    cloudflareTest({
      // The unit suite never reaches out to the real Cloudflare account — D1,
      // KV, DO, and AI are all provided by miniflare locally. remoteBindings
      // defaults to true in 0.18.x, which would try to start a remote proxy
      // session (and fail in non-interactive CI). Pin it off.
      remoteBindings: false,
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        // M1.10 (2): pin the compat date so tests run at production's date.
        // Must match wrangler.jsonc `compatibility_date` exactly.
        compatibilityDate: "2026-07-01",
        // M3.1: match wrangler.jsonc `compatibility_flags`. The `agents` package
        // (McpAgent base class) and the MCP SDK require nodejs_compat; without
        // it, importing the MCP server throws at test load.
        compatibilityFlags: ["nodejs_compat"],
        // D1 + KV + AI bindings are auto-provided by miniflare from
        // wrangler.jsonc. The AVAILABILITY_PROVIDER override keeps unit tests
        // off the hybrid path that needs real Registrar credentials.
        bindings: {
          AVAILABILITY_PROVIDER: "rdap",
          // Free logos closed by default so Pro-gate tests stay meaningful;
          // public-logo.test.ts opts in.
          FREE_LOGO_DAILY_BUDGET_CENTS: "0",
        },
      },
    }),
  ],
  test: {
    // M3: apply D1 schema migrations (0001 + 0002) to the miniflare DB before
    // each test file. The cloudflare pool does not auto-apply migrations_dir
    // SQL; without this, D1-backed tests fail with "no such table". Until M3
    // no test touched D1, so the gap was invisible. See test/setup.ts.
    setupFiles: ["./test/setup.ts"],
    // M3.2 + M4.1: the GENERATORS run in the Node pool (they write the host
    // filesystem) via dedicated configs + `pnpm test:mcp-snapshots` /
    // `pnpm docs:api`. Exclude them from this cloudflare-pool run so `pnpm test`
    // stays sandbox-safe and does not duplicate the generators' work. Each has a
    // paired cloudflare-pool SYNC test (test/mcp.test.ts, test/api-reference
    // .sync.test.ts) that DOES run here and catches drift.
    exclude: [
      "**/node_modules/**",
      "**/dist/**",
      "test/mcp-snapshots.gen.test.ts",
      "test/api-reference.gen.test.ts",
    ],
  },
});
