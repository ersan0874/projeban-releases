-- v1.4: passwords stay on the phone. The server keeps only each entry's
-- title and project (so MCP can list them); reading, changing or deleting
-- a password goes through a request the user approves on the phone.
-- Earlier versions stored the whole entry in plain text: wipe it.
UPDATE vault SET username = '', secret = '', url = '', notes = '';

-- One row per MCP request on a vault entry.
--   action  create | read | update | delete
--   status  pending → approved (read: payload holds the entry for a while)
--           or denied; update/delete become done when the phone applied
--           them; create rows are removed once the phone has stored them.
--   payload JSON: the new fields (create/update) or, after an approved
--           read, the entry. Never written to the activity log.
CREATE TABLE vault_requests (
  id TEXT PRIMARY KEY,
  action TEXT NOT NULL,
  entry_id TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  payload TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending',
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX vault_requests_entry ON vault_requests (entry_id, action);
