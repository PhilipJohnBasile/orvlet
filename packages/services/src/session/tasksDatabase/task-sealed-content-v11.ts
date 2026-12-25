// Frozen once released: this SQL text is the checksum input of migration
// "0011_task_sealed_content_v2" (specs/encrypted-storage.md, "Formats").
//
// Sealed values moved to format 2 (`orvenc2:`, bound to the task). The triggers of 0010 accepted
// only `orvenc1:`; this replaces them with the same triggers for the new prefix.
export const TASK_SEALED_CONTENT_V2_MIGRATION_SQL = `
DROP TRIGGER IF EXISTS tasks_sealed_content_insert;
DROP TRIGGER IF EXISTS tasks_sealed_content_update;
DROP TRIGGER IF EXISTS tasks_sealed_title_insert;
DROP TRIGGER IF EXISTS tasks_sealed_title_update;

CREATE TRIGGER IF NOT EXISTS tasks_sealed_content_insert BEFORE INSERT ON tasks
WHEN EXISTS (SELECT 1 FROM task_storage_setting WHERE key = 'mode' AND value = 'encrypted')
  AND (new.searchable_text <> ''
    OR new.meta_json NOT LIKE 'orvenc2:%'
    OR (new.sealed_text IS NOT NULL AND new.sealed_text NOT LIKE 'orvenc2:%'))
BEGIN
  SELECT RAISE(ABORT, 'orvlet_encrypted_storage_requires_sealed_content');
END;

CREATE TRIGGER IF NOT EXISTS tasks_sealed_content_update BEFORE UPDATE OF searchable_text, meta_json, sealed_text ON tasks
WHEN EXISTS (SELECT 1 FROM task_storage_setting WHERE key = 'mode' AND value = 'encrypted')
  AND (new.searchable_text <> ''
    OR new.meta_json NOT LIKE 'orvenc2:%'
    OR (new.sealed_text IS NOT NULL AND new.sealed_text NOT LIKE 'orvenc2:%'))
BEGIN
  SELECT RAISE(ABORT, 'orvlet_encrypted_storage_requires_sealed_content');
END;

CREATE TRIGGER IF NOT EXISTS tasks_sealed_title_insert BEFORE INSERT ON tasks
WHEN EXISTS (SELECT 1 FROM task_storage_setting WHERE key = 'titles' AND value = 'encrypted')
  AND new.title <> '' AND new.title NOT LIKE 'orvenc2:%'
BEGIN
  SELECT RAISE(ABORT, 'orvlet_encrypted_storage_requires_sealed_content');
END;

CREATE TRIGGER IF NOT EXISTS tasks_sealed_title_update BEFORE UPDATE OF title ON tasks
WHEN EXISTS (SELECT 1 FROM task_storage_setting WHERE key = 'titles' AND value = 'encrypted')
  AND new.title <> '' AND new.title NOT LIKE 'orvenc2:%'
BEGIN
  SELECT RAISE(ABORT, 'orvlet_encrypted_storage_requires_sealed_content');
END;
`;
