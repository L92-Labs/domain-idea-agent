import { defineConfig } from "vitest/config";

/**
 * Dedicated vitest config for the MCP snapshot GENERATOR (M3.2).
 *
 * The default vitest.config.ts uses the cloudflare:test pool (miniflare
 * workerd), which SANDBOXES the host filesystem — it can read committed files
 * but cannot write them, so it cannot regenerate apps/api/mcp/snapshots/*.json.
 * This config runs in the plain Node pool (no cloudflare plugin), where
 * node:fs writes work, and includes ONLY the generator test file.
 *
 *   pnpm test:mcp-snapshots
 *
 * Run it whenever a tool's input shape or description changes; commit the
 * resulting diff. The cloudflare-pool parity test (test/mcp.test.ts) then
 * fails if a future PR forgets to regenerate.
 */
export default defineConfig({
  test: {
    include: ["test/mcp-snapshots.gen.test.ts"],
    // Keep this self-contained: it must not pull in the cloudflare pool or the
    // D1 migration setup (neither is needed — the generator never touches a
    // Worker binding, only the pure-JS McpServer + in-memory client).
  },
});
