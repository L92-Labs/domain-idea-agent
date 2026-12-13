import { defineConfig } from "vitest/config";

/**
 * Dedicated vitest config for the API reference GENERATOR (M4.1).
 *
 * The default vitest.config.ts uses the cloudflare:test pool (miniflare
 * workerd), which SANDBOXES the host filesystem — it can read committed files
 * (via Vite's ?raw loader, at test-transform time) but cannot WRITE them. This
 * config runs in the plain Node pool, where node:fs writes work, and includes
 * ONLY the generator test file.
 *
 *   pnpm docs:api
 *   pnpm --filter @domain-idea-agent/api docs:api
 *
 * Run it whenever a schema in packages/schemas or an entry in
 * apps/api/src/docs/routes.ts changes; commit the resulting diff. The
 * cloudflare-pool sync test (test/api-reference.sync.test.ts, in the default
 * `pnpm test`) then fails if a future PR changes a shape without regenerating.
 *
 * Mirrors vitest.snapshots.config.ts (the MCP snapshot generator).
 */
export default defineConfig({
  test: {
    include: ["test/api-reference.gen.test.ts"],
    // Self-contained: no cloudflare pool, no D1 migrations. The generator only
    // touches the pure builders in src/docs (which import the Zod schemas +
    // zod-to-json-schema) + node:fs to write the two output files.
  },
});
