-- Allow X (Twitter) connections. SQLite can't change a CHECK constraint, so the
-- table is rebuilt with the same columns and every row copied across.
CREATE TABLE connections_new (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  platform TEXT NOT NULL CHECK (platform IN ('google', 'meta', 'reddit', 'tiktok', 'linkedin', 'x')),
  account_id TEXT NOT NULL,
  account_name TEXT,
  currency TEXT NOT NULL,
  secret TEXT NOT NULL,
  expires_at INTEGER,
  connected_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, platform)
);
INSERT INTO connections_new SELECT user_id, platform, account_id, account_name, currency, secret, expires_at, connected_at FROM connections;
DROP TABLE connections;
ALTER TABLE connections_new RENAME TO connections;
