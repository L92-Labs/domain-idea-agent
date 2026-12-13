-- T4/P3 — store the registry-reported expiry on watchlist rows so the cron
-- can prioritize soon-to-drop domains and the notification email can cite it.
-- Nullable: only RDAP-verified taken domains carry an expiry.
ALTER TABLE watchlists ADD COLUMN expires_at TEXT;
