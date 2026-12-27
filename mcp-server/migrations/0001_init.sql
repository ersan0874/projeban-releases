-- Projeban cloud schema. Mirrors the app's SQLite tables (snake_case,
-- booleans as 0/1, times as epoch ms). No foreign keys: sync may deliver
-- children before their parents.
-- Every write stamps the row with a global, monotonically increasing `seq`
-- (kept in meta['seq']) so clients can pull "everything after seq N".

CREATE TABLE meta (
  key TEXT PRIMARY KEY,
  value
);
INSERT INTO meta (key, value) VALUES ('seq', 0);

CREATE TABLE projects (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL DEFAULT '',
  description TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL DEFAULT 'personal',
  status TEXT NOT NULL DEFAULT 'active',
  category TEXT NOT NULL DEFAULT '',
  color INTEGER NOT NULL DEFAULT 4284181759,
  sort_order INTEGER NOT NULL DEFAULT 0,
  current_phase_id TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  seq INTEGER NOT NULL
);
CREATE INDEX projects_seq ON projects (seq);

CREATE TABLE phases (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  sort_order INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  seq INTEGER NOT NULL
);
CREATE INDEX phases_seq ON phases (seq);

CREATE TABLE tasks (
  id TEXT PRIMARY KEY,
  phase_id TEXT,
  parent_id TEXT,
  title TEXT NOT NULL DEFAULT '',
  done INTEGER NOT NULL DEFAULT 0,
  progress INTEGER NOT NULL DEFAULT 0,
  how_to TEXT NOT NULL DEFAULT '',
  how_done TEXT NOT NULL DEFAULT '',
  stuck INTEGER NOT NULL DEFAULT 0,
  stuck_note TEXT NOT NULL DEFAULT '',
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  completed_at INTEGER,
  updated_at INTEGER NOT NULL,
  seq INTEGER NOT NULL,
  due_at INTEGER,
  remind_at INTEGER,
  priority INTEGER NOT NULL DEFAULT 0,
  time_spent_ms INTEGER NOT NULL DEFAULT 0,
  timer_started_at INTEGER,
  estimate_min INTEGER,
  scheduled_date TEXT,
  scheduled_start INTEGER,
  scheduled_minutes INTEGER
);
CREATE INDEX tasks_seq ON tasks (seq);
CREATE INDEX tasks_scheduled ON tasks (scheduled_date);

CREATE TABLE ideas (
  id TEXT PRIMARY KEY,
  text TEXT NOT NULL DEFAULT '',
  category TEXT NOT NULL DEFAULT '',
  project_id TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  seq INTEGER NOT NULL
);
CREATE INDEX ideas_seq ON ideas (seq);

CREATE TABLE deleted (
  table_name TEXT NOT NULL,
  id TEXT NOT NULL,
  deleted_at INTEGER NOT NULL,
  seq INTEGER NOT NULL,
  PRIMARY KEY (table_name, id)
);
CREATE INDEX deleted_seq ON deleted (seq);

CREATE TABLE activity (
  seq INTEGER PRIMARY KEY,
  at INTEGER NOT NULL,
  tool TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT ''
);
