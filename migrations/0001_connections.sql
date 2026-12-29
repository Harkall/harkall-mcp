-- One row per user who has signed in to this Harkall server.
CREATE TABLE users (
  id TEXT PRIMARY KEY,
  email TEXT,
  -- Highest daily budget, in USD, that a change through Harkall may set.
  -- NULL means budget changes are refused until the user picks a limit.
  max_daily_usd REAL,
  created_at INTEGER NOT NULL
);
-- The ad account a user connected on each platform. Tokens are encrypted
-- with TOKEN_ENCRYPTION_KEY (AES-GCM) before they are stored.
CREATE TABLE connections (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  platform TEXT NOT NULL CHECK (platform IN ('google', 'meta', 'reddit', 'tiktok')),
  account_id TEXT NOT NULL,
  account_name TEXT,
  currency TEXT NOT NULL,
  secret TEXT NOT NULL,
  expires_at INTEGER,
  connected_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, platform)
);
