-- Trial reels (2026-12-28). Instagram reports no trial flag, so a reel is a
-- trial when it was published as one from Projeban (source 'auto') or the
-- user marked it by hand (source 'manual'). graduated_at is set by the
-- user only: Instagram does not report graduation either.
CREATE TABLE ig_trial_marks (
  account_id TEXT NOT NULL,
  platform_post_id TEXT NOT NULL,
  source TEXT NOT NULL,
  graduation_strategy TEXT,
  marked_at INTEGER NOT NULL,
  graduated_at INTEGER,
  PRIMARY KEY (account_id, platform_post_id)
);
