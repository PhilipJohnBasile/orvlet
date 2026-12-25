// Frozen once released: this SQL text is the checksum input of migration
// "0010_task_sealed_content" (specs/encrypted-storage.md, "What is encrypted").
//
// Adds `sealed_text` (the task's search text, encrypted, while the index is in encrypted mode; the
// FTS-indexed `searchable_text` is then kept empty), the storage guard table and triggers that abort
// any write of plaintext content while the guard says `encrypted`. Existing rows are unchanged.
export const TASK_SEALED_CONTENT_MIGRATION_SQL = `
ALTER TABLE tasks ADD COLUMN sealed_text TEXT;

CREATE TABLE IF NOT EXISTS task_storage_setting (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TRIGGER IF NOT EXISTS tasks_sealed_content_insert BEFORE INSERT ON tasks
WHEN EXISTS (SELECT 1 FROM task_storage_setting WHERE key = 'mode' AND value = 'encrypted')
  AND (new.searchable_text <> ''
    OR new.meta_json NOT LIKE 'orvenc1:%'
    OR (new.sealed_text IS NOT NULL AND new.sealed_text NOT LIKE 'orvenc1:%'))
BEGIN
  SELECT RAISE(ABORT, 'orvlet_encrypted_storage_requires_sealed_content');
END;

CREATE TRIGGER IF NOT EXISTS tasks_sealed_content_update BEFORE UPDATE OF searchable_text, meta_json, sealed_text ON tasks
WHEN EXISTS (SELECT 1 FROM task_storage_setting WHERE key = 'mode' AND value = 'encrypted')
  AND (new.searchable_text <> ''
    OR new.meta_json NOT LIKE 'orvenc1:%'
    OR (new.sealed_text IS NOT NULL AND new.sealed_text NOT LIKE 'orvenc1:%'))
BEGIN
  SELECT RAISE(ABORT, 'orvlet_encrypted_storage_requires_sealed_content');
END;

CREATE TRIGGER IF NOT EXISTS tasks_sealed_title_insert BEFORE INSERT ON tasks
WHEN EXISTS (SELECT 1 FROM task_storage_setting WHERE key = 'titles' AND value = 'encrypted')
  AND new.title <> '' AND new.title NOT LIKE 'orvenc1:%'
BEGIN
  SELECT RAISE(ABORT, 'orvlet_encrypted_storage_requires_sealed_content');
END;

CREATE TRIGGER IF NOT EXISTS tasks_sealed_title_update BEFORE UPDATE OF title ON tasks
WHEN EXISTS (SELECT 1 FROM task_storage_setting WHERE key = 'titles' AND value = 'encrypted')
  AND new.title <> '' AND new.title NOT LIKE 'orvenc1:%'
BEGIN
  SELECT RAISE(ABORT, 'orvlet_encrypted_storage_requires_sealed_content');
END;
`;
