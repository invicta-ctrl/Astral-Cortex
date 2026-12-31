-- Astral Cortex Cloud D1 Schema (Always-On Memory Mirror + Bidirectional Outbox Sync)
CREATE TABLE IF NOT EXISTS engrams (
  engram_id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  shelf TEXT NOT NULL,
  author_role TEXT NOT NULL,
  source_platform TEXT NOT NULL,
  source_app TEXT NOT NULL,
  title TEXT NOT NULL,
  content TEXT NOT NULL,
  project_slug TEXT,
  tags_json TEXT NOT NULL DEFAULT '[]',
  redacted INTEGER NOT NULL DEFAULT 0,
  sha256 TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_engrams_shelf_created ON engrams(shelf, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_engrams_project ON engrams(project_slug, created_at DESC);

CREATE VIRTUAL TABLE IF NOT EXISTS engrams_fts USING fts5(
  engram_id UNINDEXED,
  title,
  content,
  tags
);

CREATE TABLE IF NOT EXISTS folios (
  project_slug TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  status TEXT NOT NULL,
  markdown TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS digests (
  name TEXT PRIMARY KEY,
  content TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sync_outbox (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  op TEXT NOT NULL,
  idempotency_key TEXT NOT NULL UNIQUE,
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  pulled INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_outbox_pulled ON sync_outbox(pulled, id);

-- One row for each app or device the owner approved (worker/src/grants.ts). Revoking it ends its tokens at once.
CREATE TABLE IF NOT EXISTS grants (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_used INTEGER NOT NULL,
  revoked_at INTEGER
);
