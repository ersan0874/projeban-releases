-- Project model (2026-12-15): a phase (stage) can belong to a named
-- branch after launch; '' = main trunk. Old clients omit the column on
-- push and it defaults to trunk; new clients read it back.
ALTER TABLE phases ADD COLUMN branch TEXT NOT NULL DEFAULT '';
