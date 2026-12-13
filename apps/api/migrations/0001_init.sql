-- Migration 0001 — initial schema (spec §5)
-- users: API-key-authenticated callers (Pro tier / MCP higher limits).
-- watchlists: domains a user wants notified about when they become available.

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,            -- nanoid
  email TEXT UNIQUE NOT NULL,
  api_key_hash TEXT UNIQUE,       -- sha256; raw key shown once
  tier TEXT NOT NULL DEFAULT 'free',
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS watchlists (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  domain TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'watching',  -- watching|available_notified|expired
  last_checked_at INTEGER,
  notified_at INTEGER,
  created_at INTEGER NOT NULL,
  UNIQUE(user_id, domain)
);

CREATE INDEX IF NOT EXISTS idx_watchlists_status ON watchlists(status);
