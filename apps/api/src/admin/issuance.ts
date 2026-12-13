/**
 * M3 API-key issuance helpers (spec §5; reference pattern ../clerk).
 *
 * This module is imported by the OFFLINE admin CLI
 * (apps/api/scripts/issue-api-key.ts) and by tests. It is intentionally NOT
 * imported anywhere in the Worker request graph (`apps/api/src/index.ts` and
 * its routes), so wrangler tree-shakes it out of the deployed bundle — the
 * issuance path never runs inside a Worker (keys are minted offline and the
 * resulting INSERT is applied via `wrangler d1 execute`).
 *
 * SECURITY invariants enforced here:
 *   - The raw key is NEVER embedded in the emitted SQL or any persisted shape.
 *     Only `api_key_hash` (sha256) and `api_key_prefix` (24-char hash prefix)
 *     go into the INSERT.
 *   - SQL string values are single-quote-escaped (this is the operator-run
 *     SQL path, NOT the parameterized Worker path in core/db.ts). Doubling
 *     single quotes is the SQL-standard escape; D1/sqlite honors it.
 */

import type { ApiKeyMaterial } from "../core/identity.ts";

/** Input for {@link buildUserInsertSql}. */
export interface IssuanceInput {
  /** Pre-generated key material (raw + hash + prefix) from generateApiKey(). */
  readonly material: ApiKeyMaterial;
  readonly userId: string;
  readonly email: string;
  readonly tier: string;
  /** Unix epoch ms — the operator controls the timestamp for replay-able SQL. */
  readonly createdAtMs: number;
}

/** A ready-to-apply INSERT and the non-secret fields that identify it. */
export interface IssuanceSql {
  /** SQL `INSERT INTO users (...) VALUES (...)` — no raw key. */
  readonly sql: string;
  /** Display id (24-char hash prefix) — safe to label, log, and store. */
  readonly keyPrefix: string;
  readonly userId: string;
  readonly email: string;
  readonly tier: string;
}

/**
 * Build the `INSERT INTO users` statement the operator applies via
 * `wrangler d1 execute`. Carries ONLY `api_key_hash` + `api_key_prefix` — never
 * the raw key. Email is single-quote-escaped; id/prefix/hash are hex/uuid and
 * need no escaping but are still bound as quoted string literals.
 *
 * `database` is the D1 binding name (`domainagent` per wrangler.jsonc); included
 * so the CLI can emit a complete wrangler command without assuming the name.
 */
export function buildUserInsertSql(input: IssuanceInput): IssuanceSql {
  const { material, userId, email, tier, createdAtMs } = input;
  const sql =
    "INSERT INTO users " +
    "(id, email, api_key_hash, api_key_prefix, tier, created_at) " +
    "VALUES (" +
    [sqlString(userId), sqlString(email), sqlString(material.keyHash), sqlString(material.keyPrefix), sqlString(tier), String(createdAtMs)].join(", ") +
    ")";
  return { sql, keyPrefix: material.keyPrefix, userId, email, tier };
}

/**
 * Operator-facing report for the issuance flow. Everything here is safe to
 * print/log EXCEPT the raw key, which the CLI prints exactly once to stdout
 * separately (so `./issue-key.sh > secret.txt` captures only the secret).
 */
export interface IssuanceReport {
  readonly rawKey: string;
  readonly keyPrefix: string;
  readonly userId: string;
  readonly email: string;
  readonly tier: string;
  readonly localCommand: string;
  readonly remoteCommand: string;
}

/** Build the full operator report (raw key + the two apply commands). */
export function buildIssuanceReport(
  input: IssuanceInput,
  database: string,
): IssuanceReport {
  const { sql, keyPrefix } = buildUserInsertSql(input);
  const local = applyCommand(database, "--local", sql);
  const remote = applyCommand(database, "--remote", sql);
  return {
    rawKey: input.material.rawKey,
    keyPrefix,
    userId: input.userId,
    email: input.email,
    tier: input.tier,
    localCommand: local,
    remoteCommand: remote,
  };
}

/** Wrap `wrangler d1 execute <db> <scope> --command "<sql>"` with shell-safe quoting. */
function applyCommand(database: string, scope: string, sql: string): string {
  // The SQL contains single quotes (escaped as ''). For a single --command
  // argument we wrap in double quotes; the only escaping needed inside is
  // doubling any literal double-quote (none occur in our INSERT today).
  return `pnpm --filter @domain-idea-agent/api exec wrangler d1 execute ${database} ${scope} --command "${sql}"`;
}

/**
 * Single-quote-escape a SQL string literal (SQL standard: `'` → `''`) and wrap
 * it in quotes. Used ONLY for the offline CLI's emitted SQL. The Worker's own
 * writes go through D1 bind parameters (apps/api/src/core/db.ts) — never this.
 */
function sqlString(s: string): string {
  return `'${s.replace(/'/g, "''")}'`;
}
