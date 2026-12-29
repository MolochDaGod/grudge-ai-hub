-- Spawn user deploys. Asset pointers only.
-- Player bag, roster, and wallet stay on Railway. Spawn world scripts do not call this table.

CREATE TABLE IF NOT EXISTS spawn_deploys (
  id          TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
  grudge_id   TEXT NOT NULL,
  world       TEXT NOT NULL,
  role        TEXT NOT NULL DEFAULT 'dev',
  model       TEXT NOT NULL,
  assets_json TEXT NOT NULL DEFAULT '[]',
  note        TEXT,
  created_at  TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at  TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (grudge_id, world)
);

CREATE INDEX IF NOT EXISTS idx_spawn_deploys_owner
  ON spawn_deploys (grudge_id, updated_at);
