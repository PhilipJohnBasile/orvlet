// Frozen once released: this SQL text is the checksum input of migration "0006_task_search_fts"
// (specs/session-search.md). Changing a single byte makes every database that already applied it fail
// with checksum_mismatch; add a new migration instead.
//
// It only adds objects: an external-content FTS5 table over tasks(title, searchable_text), the three
// triggers that keep it in sync, and a rebuild that indexes every existing row.
export const TASK_SEARCH_FTS_MIGRATION_SQL = `
CREATE VIRTUAL TABLE IF NOT EXISTS tasks_search_fts USING fts5(
  title,
  searchable_text,
  content='tasks',
  content_rowid='rowid',
  tokenize='unicode61 remove_diacritics 2'
);

CREATE TRIGGER IF NOT EXISTS tasks_search_fts_after_insert AFTER INSERT ON tasks BEGIN
  INSERT INTO tasks_search_fts(rowid, title, searchable_text)
  VALUES (new.rowid, new.title, new.searchable_text);
END;

CREATE TRIGGER IF NOT EXISTS tasks_search_fts_after_delete AFTER DELETE ON tasks BEGIN
  INSERT INTO tasks_search_fts(tasks_search_fts, rowid, title, searchable_text)
  VALUES ('delete', old.rowid, old.title, old.searchable_text);
END;

CREATE TRIGGER IF NOT EXISTS tasks_search_fts_after_update
AFTER UPDATE OF title, searchable_text ON tasks
WHEN old.title IS NOT new.title OR old.searchable_text IS NOT new.searchable_text BEGIN
  INSERT INTO tasks_search_fts(tasks_search_fts, rowid, title, searchable_text)
  VALUES ('delete', old.rowid, old.title, old.searchable_text);
  INSERT INTO tasks_search_fts(rowid, title, searchable_text)
  VALUES (new.rowid, new.title, new.searchable_text);
END;

INSERT INTO tasks_search_fts(tasks_search_fts) VALUES ('rebuild');
`;
