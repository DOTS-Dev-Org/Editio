-- editio schema (D1 / SQLite + FTS5)
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS libraries (
  id          TEXT PRIMARY KEY,          -- /owner/repo
  name        TEXT NOT NULL,
  description TEXT,
  homepage    TEXT,
  repo        TEXT,
  license     TEXT,
  source_url  TEXT,
  popularity  INTEGER NOT NULL DEFAULT 0,
  updated_at  TEXT
);

CREATE TABLE IF NOT EXISTS aliases (
  alias      TEXT PRIMARY KEY,
  library_id TEXT NOT NULL REFERENCES libraries(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_aliases_library ON aliases(library_id);

CREATE TABLE IF NOT EXISTS versions (
  library_id    TEXT NOT NULL REFERENCES libraries(id) ON DELETE CASCADE,
  version       TEXT NOT NULL,
  major         INTEGER,
  status        TEXT NOT NULL DEFAULT 'pending',   -- pending | ready | failed
  source_commit TEXT,
  checksum      TEXT,
  chunk_count   INTEGER NOT NULL DEFAULT 0,
  indexed_at    TEXT,
  PRIMARY KEY (library_id, version)
);
CREATE INDEX IF NOT EXISTS idx_versions_library ON versions(library_id, indexed_at DESC);

CREATE TABLE IF NOT EXISTS chunks (
  id           INTEGER PRIMARY KEY,      -- rowid used by FTS5
  key          TEXT NOT NULL UNIQUE,     -- stable id: lib@version:page#anchor
  library_id   TEXT NOT NULL,
  version      TEXT NOT NULL,
  major        INTEGER,
  title        TEXT,
  heading_path TEXT,
  page         TEXT,
  anchor       TEXT,
  lang         TEXT,
  kind         TEXT,                     -- prose | code | api
  source_url   TEXT,
  content      TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_chunks_lookup ON chunks(library_id, version);
CREATE INDEX IF NOT EXISTS idx_chunks_page ON chunks(library_id, page);

CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(
  title,
  heading_path,
  content,
  page,
  content = 'chunks',
  content_rowid = 'id',
  tokenize = 'unicode61 remove_diacritics 2'
);

CREATE TRIGGER IF NOT EXISTS chunks_ai AFTER INSERT ON chunks BEGIN
  INSERT INTO chunks_fts(rowid, title, heading_path, content, page)
  VALUES (new.id, new.title, new.heading_path, new.content, new.page);
END;

CREATE TRIGGER IF NOT EXISTS chunks_ad AFTER DELETE ON chunks BEGIN
  INSERT INTO chunks_fts(chunks_fts, rowid, title, heading_path, content, page)
  VALUES ('delete', old.id, old.title, old.heading_path, old.content, old.page);
END;

-- simple audit log for ingest runs
CREATE TABLE IF NOT EXISTS ingest_runs (
  id         INTEGER PRIMARY KEY,
  library_id TEXT NOT NULL,
  version    TEXT NOT NULL,
  status     TEXT NOT NULL,
  chunks     INTEGER NOT NULL DEFAULT 0,
  bytes      INTEGER NOT NULL DEFAULT 0,
  error      TEXT,
  created_at TEXT NOT NULL
);
