-- Project calendar (2026-12-24): a task's reminder can ring as a loud
-- alarm instead of a plain notification, and links / files can be pinned
-- to one task. Old clients omit both on push and they fall back to
-- "plain reminder" and "project-wide".
ALTER TABLE tasks ADD COLUMN alarm INTEGER NOT NULL DEFAULT 0;
ALTER TABLE resources ADD COLUMN task_id TEXT;
