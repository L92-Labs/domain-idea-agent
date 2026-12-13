-- P4 — shareable shortlists. Anonymous, id-keyed snapshots of a result set.
-- No PII: id is a random URL-safe token; payload is the NameResult[] the
-- creator chose to publish. Rows are pruned by a cron job after 90 days.
CREATE TABLE IF NOT EXISTS shortlists (
  id TEXT PRIMARY KEY,
  payload TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
