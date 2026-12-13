/**
 * Thin raw D1 access layer for the M3 identity + watchlist tables (spec §5).
 *
 * This is the ONLY place the Worker reads/writes the `users` and `watchlists`
 * tables. No ORM (§14 minimal-deps) — just parameterized `prepare().bind()`.
 * Every caller value flows through a `?` bind parameter; nothing is ever
 * string-interpolated into SQL. Keeping the SQL surface centralized here makes
 * it auditable in one place and keeps injection-prone string building out of
 * routes and middleware.
 *
 * Row types mirror apps/api/migrations/0001_init.sql (+ 0002 prefix column).
 * Nullable columns are typed `| null`; D1 returns them verbatim.
 */

/** Canonical users row shape (matches the table after migration 0002). */
export interface UserRow {
  readonly id: string;
  readonly email: string;
  /** sha256hex(rawKey) — the lookup + verify column. UNIQUE. */
  readonly api_key_hash: string | null;
  /** First 24 hex chars of api_key_hash. Non-secret index/display id. */
  readonly api_key_prefix: string | null;
  /** "free" | "pro" (manually assigned per §8b until v2 entitlement). */
  readonly tier: string;
  readonly created_at: number;
}

/** Canonical watchlists row shape (matches migration 0004). */
export interface WatchlistRow {
  readonly id: string;
  readonly user_id: string;
  readonly domain: string;
  /** "watching" | "available_notified" | "expired" (spec §5). */
  readonly status: string;
  readonly last_checked_at: number | null;
  readonly notified_at: number | null;
  readonly created_at: number;
  /** P3 — registry expiry (ISO) for taken domains; null when unknown. */
  readonly expires_at: string | null;
}

/** Minimal resolved identity surfaced by `getUserByKeyHash` to the auth layer. */
export interface UserIdentity {
  readonly userId: string;
  readonly tier: string;
}

// Column lists are inlined into each query so the SELECT shape matches the row
// mappers 1:1 (a forgotten column would silently surface as undefined).
const USER_COLS =
  "id, email, api_key_hash, api_key_prefix, tier, created_at";
const WATCHLIST_COLS =
  "id, user_id, domain, status, last_checked_at, notified_at, created_at, expires_at";

type DbRow = Record<string, unknown>;

function rowToUser(r: DbRow): UserRow {
  return {
    id: String(r["id"]),
    email: String(r["email"]),
    api_key_hash: (r["api_key_hash"] as string | null) ?? null,
    api_key_prefix: (r["api_key_prefix"] as string | null) ?? null,
    tier: String(r["tier"]),
    created_at: Number(r["created_at"]),
  };
}

function rowToWatchlist(r: DbRow): WatchlistRow {
  return {
    id: String(r["id"]),
    user_id: String(r["user_id"]),
    domain: String(r["domain"]),
    status: String(r["status"]),
    last_checked_at: (r["last_checked_at"] as number | null) ?? null,
    notified_at: (r["notified_at"] as number | null) ?? null,
    created_at: Number(r["created_at"]),
    expires_at: (r["expires_at"] as string | null) ?? null,
  };
}

/**
 * Look up a user by their api_key_hash (sha256hex of the raw key). Hits the
 * UNIQUE index on api_key_hash — the single fastest path. Returns null when
 * the key is unknown (the auth middleware downgrades that to anonymous).
 */
export async function getUserByKeyHash(
  db: D1Database,
  keyHash: string,
): Promise<UserRow | null> {
  const row = await db
    .prepare(`SELECT ${USER_COLS} FROM users WHERE api_key_hash = ? LIMIT 1`)
    .bind(keyHash)
    .first<DbRow>();
  return row ? rowToUser(row) : null;
}

/** Look up a user by primary key. Used by watchlist ownership checks + admin. */
export async function getUserById(
  db: D1Database,
  userId: string,
): Promise<UserRow | null> {
  const row = await db
    .prepare(`SELECT ${USER_COLS} FROM users WHERE id = ? LIMIT 1`)
    .bind(userId)
    .first<DbRow>();
  return row ? rowToUser(row) : null;
}

/** Input for {@link createUser}. */
export interface CreateUserInput {
  readonly id: string;
  readonly email: string;
  readonly api_key_hash: string;
  readonly api_key_prefix: string;
  readonly tier?: string;
  readonly created_at: number;
}

/**
 * Insert a users row. Used by tests (and by the issuance CLI's applied SQL,
 * which mirrors this exact INSERT). `tier` defaults to "free" per the schema.
 * Throws on UNIQUE collision (duplicate email or api_key_hash).
 */
export async function createUser(
  db: D1Database,
  input: CreateUserInput,
): Promise<UserRow> {
  await db
    .prepare(
      `INSERT INTO users (id, email, api_key_hash, api_key_prefix, tier, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      input.id,
      input.email,
      input.api_key_hash,
      input.api_key_prefix,
      input.tier ?? "free",
      input.created_at,
    )
    .run();
  const created = await getUserById(db, input.id);
  if (!created) throw new Error(`createUser: row ${input.id} did not round-trip`);
  return created;
}

/** Input for {@link createWatchlist}. */
export interface CreateWatchlistInput {
  readonly id: string;
  readonly user_id: string;
  readonly domain: string;
  readonly created_at: number;
  /** P3 — registry expiry (ISO) when known; purely informational. */
  readonly expires_at?: string | null;
}

/**
 * Insert a watchlists row in the default `watching` status. Throws on the
 * UNIQUE(user_id, domain) collision (a domain can only be watched once per user).
 */
export async function createWatchlist(
  db: D1Database,
  input: CreateWatchlistInput,
): Promise<WatchlistRow> {
  await db
    .prepare(
      `INSERT INTO watchlists (id, user_id, domain, status, created_at, expires_at)
       VALUES (?, ?, ?, 'watching', ?, ?)`,
    )
    .bind(input.id, input.user_id, input.domain, input.created_at, input.expires_at ?? null)
    .run();
  const created = await db
    .prepare(`SELECT ${WATCHLIST_COLS} FROM watchlists WHERE id = ? LIMIT 1`)
    .bind(input.id)
    .first<DbRow>();
  if (!created) throw new Error(`createWatchlist: row ${input.id} did not round-trip`);
  return rowToWatchlist(created);
}

/** List all watchlist rows for a user, newest first. */
export async function listWatchlists(
  db: D1Database,
  userId: string,
): Promise<WatchlistRow[]> {
  const res = await db
    .prepare(
      `SELECT ${WATCHLIST_COLS} FROM watchlists
       WHERE user_id = ?
       ORDER BY created_at DESC`,
    )
    .bind(userId)
    .all<DbRow>();
  return (res.results ?? []).map(rowToWatchlist);
}

/**
 * Delete a watchlist row scoped to `user_id` (ownership guard at the SQL layer
 * — a caller can never delete another user's row even if they know its id).
 * Returns true iff a row was removed.
 */
export async function deleteWatchlist(
  db: D1Database,
  input: { id: string; user_id: string },
): Promise<boolean> {
  const res = await db
    .prepare(`DELETE FROM watchlists WHERE id = ? AND user_id = ?`)
    .bind(input.id, input.user_id)
    .run();
  return (res.meta?.changes ?? 0) > 0;
}

/**
 * M3.6 cron — page the rows the 6h sweep must re-check. Returns rows in
 * `watching` status, oldest-checked first (NULL last_checked_at sorts first in
 * SQLite ASC ordering), capped at `limit`. The status filter is the load-bearing
 * transactional idempotency guard: a row already moved to `available_notified`
 * is never re-enqueued, so a notification can be delivered at most once per
 * transition even if the cron is invoked twice in the same window.
 *
 * T4 — drop-aware priority: rows whose stored expiry is within 45 days (or
 * already past) are checked before everything else, so a domain approaching
 * its drop window is re-verified on EVERY run while sleepy long-dated watches
 * cycle at the flat cadence.
 */
export async function listWatchingForCron(
  db: D1Database,
  limit: number,
  nowMs: number = Date.now(),
): Promise<WatchlistRow[]> {
  const soonCutoff = new Date(nowMs + 45 * 24 * 60 * 60 * 1000).toISOString();
  const res = await db
    .prepare(
      `SELECT ${WATCHLIST_COLS} FROM watchlists
       WHERE status = 'watching'
       ORDER BY (expires_at IS NOT NULL AND expires_at <= ?) DESC,
                (last_checked_at IS NOT NULL), last_checked_at ASC
       LIMIT ?`,
    )
    .bind(soonCutoff, limit)
    .all<DbRow>();
  return (res.results ?? []).map(rowToWatchlist);
}

/**
 * M3.6 cron — record a successful availability transition + notification in one
 * idempotent UPDATE. The `WHERE status = 'watching'` clause is the guard: if the
 * row is no longer `watching` (e.g. a previous run already moved it, or the user
 * deleted it), this UPDATE is a no-op and returns false. That is exactly the
 * "do not double-notify" guarantee the spec calls for. `nowMs` is the caller's
 * single source of truth for time (cron-start epoch ms) so notified_at and
 * last_checked_at stay consistent within a run.
 *
 * Returns true iff the row was transitioned (caller emits watch.notified).
 */
export async function markWatchlistAvailableNotified(
  db: D1Database,
  input: { id: string; now_ms: number },
): Promise<boolean> {
  const res = await db
    .prepare(
      `UPDATE watchlists
         SET status = 'available_notified', notified_at = ?, last_checked_at = ?
       WHERE id = ? AND status = 'watching'`,
    )
    .bind(input.now_ms, input.now_ms, input.id)
    .run();
  return (res.meta?.changes ?? 0) > 0;
}

/**
 * M3.6 cron — bump last_checked_at for a row that was re-checked but did NOT
 * transition (still taken). Used so `listWatchingForCron`'s "oldest first"
 * ordering stays fair across runs. Idempotent by construction (last_checked_at
 * is a pure timestamp).
 */
export async function touchWatchlistChecked(
  db: D1Database,
  input: { id: string; now_ms: number },
): Promise<void> {
  await db
    .prepare(`UPDATE watchlists SET last_checked_at = ? WHERE id = ?`)
    .bind(input.now_ms, input.id)
    .run();
}

// ---- P4 shareable shortlists ----

export interface ShortlistRow {
  readonly id: string;
  /** JSON-encoded ShortlistSnapshot (validated by the route before insert). */
  readonly payload: string;
  readonly created_at: number;
}

/** Insert a shareable shortlist snapshot. Id is the read capability. */
export async function createShortlist(
  db: D1Database,
  input: { id: string; payload: string; created_at: number },
): Promise<void> {
  await db
    .prepare(`INSERT INTO shortlists (id, payload, created_at) VALUES (?, ?, ?)`)
    .bind(input.id, input.payload, input.created_at)
    .run();
}

/** Fetch a snapshot by id. Returns null when the id is unknown. */
export async function getShortlist(
  db: D1Database,
  id: string,
): Promise<ShortlistRow | null> {
  const row = await db
    .prepare(`SELECT id, payload, created_at FROM shortlists WHERE id = ? LIMIT 1`)
    .bind(id)
    .first<DbRow>();
  if (!row) return null;
  return {
    id: String(row["id"]),
    payload: String(row["payload"]),
    created_at: Number(row["created_at"]),
  };
}

/**
 * P5 — get-or-create the access-tier user row for an email. `api_key_hash`
 * stays NULL (this is NOT an API key); the row exists so a later Pro issuance
 * CLI can bind a key to the same identity, and so the tier column can be
 * elevated manually. Returns the (possibly pre-existing) row.
 */
export async function upsertAccessUser(
  db: D1Database,
  email: string,
): Promise<UserRow> {
  await db
    .prepare(
      `INSERT INTO users (id, email, tier, created_at)
       VALUES (?, ?, 'free', ?)
       ON CONFLICT(email) DO NOTHING`,
    )
    .bind(crypto.randomUUID(), email, Date.now())
    .run();
  const row = await db
    .prepare(`SELECT ${USER_COLS} FROM users WHERE email = ? LIMIT 1`)
    .bind(email)
    .first<DbRow>();
  if (!row) throw new Error(`upsertAccessUser: row for ${email} did not round-trip`);
  return rowToUser(row);
}

/**
 * P6 — self-serve key issuance: attach a freshly minted key (hash + prefix)
 * to an EXISTING access-tier user. Only succeeds when the user has NO key yet
 * (`api_key_hash IS NULL`) — a one-way, one-time attach, never a rotation.
 * Returns false when a key is already bound (409 at the route).
 */
export async function attachApiKey(
  db: D1Database,
  input: { userId: string; keyHash: string; keyPrefix: string; nowMs: number },
): Promise<boolean> {
  const res = await db
    .prepare(
      `UPDATE users
         SET api_key_hash = ?, api_key_prefix = ?
       WHERE id = ? AND api_key_hash IS NULL`,
    )
    .bind(input.keyHash, input.keyPrefix, input.userId)
    .run();
  return (res.meta?.changes ?? 0) > 0;
}
