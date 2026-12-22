-- One row per player (device): their best score. Rank = points desc, then earliest t.
CREATE TABLE IF NOT EXISTS scores (
  k          TEXT PRIMARY KEY,   -- device id (or 'anon:'+name)
  name       TEXT NOT NULL,
  points     INTEGER NOT NULL,
  hits       INTEGER NOT NULL DEFAULT 0,
  best_combo INTEGER NOT NULL DEFAULT 0,
  t          INTEGER NOT NULL    -- ms epoch when the best score was reached
);
CREATE INDEX IF NOT EXISTS idx_scores_rank ON scores (points DESC, t ASC);
