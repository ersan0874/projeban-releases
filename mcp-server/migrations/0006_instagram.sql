-- Instagram (2026-12-24): each project can manage several Instagram pages.
-- Publishing, the inbox and comments go through Zernio with one API key
-- that the phone sends once (meta 'zernio_key'); posts themselves live in
-- Zernio, so only the page <-> project links are stored here.
CREATE TABLE ig_accounts (
  project_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  username TEXT NOT NULL DEFAULT '',
  display_name TEXT NOT NULL DEFAULT '',
  picture TEXT NOT NULL DEFAULT '',
  added_at INTEGER NOT NULL,
  PRIMARY KEY (project_id, account_id)
);
CREATE INDEX ig_accounts_account ON ig_accounts (account_id);
