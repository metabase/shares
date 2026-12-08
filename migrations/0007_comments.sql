-- Comment threads on shares. A thread root has parent NULL and can have an
-- anchor (selected text of a rendered page). Replies have the root as
-- parent, its path, and no anchor. Times are ms since the epoch.
CREATE TABLE comments (
  id          TEXT PRIMARY KEY,
  share       TEXT NOT NULL REFERENCES shares(slug) ON DELETE CASCADE,
  path        TEXT NOT NULL DEFAULT '',     -- file of the share; '' = the whole share
  version     INTEGER NOT NULL,             -- the version the comment was written on
  parent      TEXT REFERENCES comments(id) ON DELETE CASCADE,
  author      TEXT NOT NULL REFERENCES users(email),  -- email, or agent:<name>
  body        TEXT NOT NULL,                -- '' after a delete
  anchor      TEXT,                         -- JSON {exact, prefix, suffix, start, heading} or NULL
  created_at  INTEGER NOT NULL,
  edited_at   INTEGER,
  resolved_at INTEGER,                      -- thread roots only
  resolved_by TEXT,
  deleted_at  INTEGER
);
CREATE INDEX comments_share ON comments(share, path, created_at);
CREATE INDEX comments_parent ON comments(parent);
