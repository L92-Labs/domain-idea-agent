-- Migration 0002 — M3 identity (spec §5; reference pattern ../clerk).
--
-- Adds api_key_prefix to users. The prefix is the first 24 hex chars of
-- sha256(raw_key) — NOT a prefix of the raw secret. Storing a raw-key prefix
-- would leak 96 of the 128 entropy bits to anyone who reads the DB and defeat
-- the hash; a hash-prefix is non-reversible and safe to store, display, and
-- index. It doubles as a human-shareable "key id" (support can ask the user
-- for the prefix to locate a row without ever seeing the secret).
--
-- The UNIQUE index on api_key_hash (from 0001) stays the primary lookup path;
-- idx_users_api_key_prefix is a redundant index for prefix-based scans.
ALTER TABLE users ADD COLUMN api_key_prefix TEXT;

CREATE INDEX IF NOT EXISTS idx_users_api_key_prefix ON users(api_key_prefix);
