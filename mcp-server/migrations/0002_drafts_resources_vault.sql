-- v1.3: drafts inbox and attachment info on ideas, each project's links /
-- addresses / files, and (only when the user turns it on in the app) the
-- password vault, so MCP clients can see everything the app has.
--
-- The ideas columns are not named like the app's (inbox, attach_name,
-- attach_mime): app versions before 1.3 would otherwise read them back and
-- drop their local attachment. Sync accepts the app's names on push.

ALTER TABLE ideas ADD COLUMN draft INTEGER NOT NULL DEFAULT 0;
ALTER TABLE ideas ADD COLUMN file_name TEXT;
ALTER TABLE ideas ADD COLUMN file_mime TEXT;

CREATE TABLE resources (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL DEFAULT 'link',
  title TEXT NOT NULL DEFAULT '',
  value TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  attach_mime TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  seq INTEGER NOT NULL
);
CREATE INDEX resources_seq ON resources (seq);

-- Plain text: the app only sends it after the user allows it, and removes
-- it all (vault_purge) when they turn that off.
CREATE TABLE vault (
  id TEXT PRIMARY KEY,
  project_id TEXT,
  title TEXT NOT NULL DEFAULT '',
  username TEXT NOT NULL DEFAULT '',
  secret TEXT NOT NULL DEFAULT '',
  url TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  seq INTEGER NOT NULL
);
CREATE INDEX vault_seq ON vault (seq);
