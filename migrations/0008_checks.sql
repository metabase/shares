-- The state of the checkboxes of a share file that every reader shares:
-- task list items of rendered markdown, and the checkboxes of HTML files
-- with a data-share-check attribute. One row per box after the first
-- change; a box with no row shows the state of the file. The key is the
-- text of the item (markdown) or the attribute value (HTML), so the state
-- stays across versions while the item stays. Times are ms since the epoch.
CREATE TABLE checks (
  share      TEXT NOT NULL REFERENCES shares(slug) ON DELETE CASCADE,
  path       TEXT NOT NULL,                 -- file of the share
  key        TEXT NOT NULL,
  checked    INTEGER NOT NULL CHECK (checked IN (0, 1)),
  changed_by TEXT NOT NULL,                 -- email, or agent:<name>
  changed_at INTEGER NOT NULL,
  PRIMARY KEY (share, path, key)
);
