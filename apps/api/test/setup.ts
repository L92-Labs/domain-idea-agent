import { beforeAll } from "vitest";
import { applyD1Migrations, env, type D1Migration } from "cloudflare:test";
import m0001 from "../migrations/0001_init.sql?raw";
import m0002 from "../migrations/0002_api_key_prefix.sql?raw";
import m0003 from "../migrations/0003_shortlists.sql?raw";
import m0004 from "../migrations/0004_watchlist_expires_at.sql?raw";

/**
 * Apply D1 schema migrations to the miniflare DB before any test runs.
 *
 * The cloudflare test pool does NOT auto-apply wrangler.jsonc `migrations_dir`
 * SQL, so without this every D1-backed test fails with "no such table". Until
 * M3 no test touched D1, so the gap was invisible.
 *
 * `applyD1Migrations` records applied migrations in a `d1_migrations` table,
 * so this is idempotent whether the pool gives each test file a fresh DB
 * (re-creates the tracking table) or a shared one (skips already-applied). The
 * migration SQL source of truth stays in apps/api/migrations/*.sql — we import
 * it verbatim via Vite's `?raw` so the test setup can never drift from prod.
 */

function toMigration(name: string, sql: string): D1Migration {
  // Strip `--`-to-end-of-line comments (both full-line AND inline trailing)
  // BEFORE splitting on `;`. Migration 0001 has inline column comments that
  // themselves contain a `;` (e.g. "api_key_hash TEXT UNIQUE, -- sha256; raw
  // key shown once"); without stripping, a naive split would cut mid-comment
  // and feed `prepare()` an orphaned fragment ("incomplete input"). Our
  // migrations use no block comments and no string literals containing `--` or
  // `;`, so a blanket `--[^\n]*` strip is safe here.
  const noComments = sql.replace(/--[^\n]*/g, "");
  const queries = noComments
    .split(";")
    .map((q) => q.trim())
    .filter((q) => q.length > 0);
  return { name, queries };
}

beforeAll(async () => {
  const db = (env as unknown as { DB: D1Database }).DB;
  await applyD1Migrations(db, [
    toMigration("0001_init.sql", m0001),
    toMigration("0002_api_key_prefix.sql", m0002),
    toMigration("0003_shortlists.sql", m0003),
    toMigration("0004_watchlist_expires_at.sql", m0004),
  ]);
});
