-- Instagram auto-replies (2026-12-24): keyword rules on comments, live
-- comments, story replies, story mentions and DMs, plus a welcome DM.
-- A rule made over MCP waits here (status 'pending_approval', no
-- zernio_id) until the phone approves it; then it is created in Zernio.
CREATE TABLE ig_rules (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  type TEXT NOT NULL,
  name TEXT NOT NULL DEFAULT '',
  keywords TEXT NOT NULL DEFAULT '[]',
  dm_text TEXT NOT NULL DEFAULT '',
  link_title TEXT NOT NULL DEFAULT '',
  link_url TEXT NOT NULL DEFAULT '',
  reply_text TEXT NOT NULL DEFAULT '',
  post_id TEXT NOT NULL DEFAULT '',
  zernio_id TEXT,
  zernio_kind TEXT,
  status TEXT NOT NULL DEFAULT 'active',
  via TEXT NOT NULL DEFAULT 'app',
  created_at INTEGER NOT NULL
);
CREATE INDEX ig_rules_project ON ig_rules (project_id);
