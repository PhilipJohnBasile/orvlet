// Frozen once released: this SQL text is the checksum input of migration
// "0013_task_search_without_private_shell" (specs/composer-context-references.md, "Title";
// specs/session-search.md).
//
// Search text indexed before private `!!command` rows were left out may contain them, and
// SearchSessions shows snippets of it to models. Plain search text with a line that starts with
// `!!` is cleared; encrypted search text cannot be inspected in SQL, so all of it is cleared. The
// Host indexes each task again, without private rows, the next time it syncs that task; until then
// the task is found by its title only. The full-text index follows through its update trigger.
//
// The encrypted-storage write guard (0010/0011) rejects any update of a row that is not fully sealed
// in the current format: plaintext rows left by an interrupted encryption, and `orvenc1:` rows. Only
// search text is cleared here (nothing is written in plaintext), so the guard's `mode` setting is
// set aside for these two statements and put back unchanged, inside the migration's transaction.
export const TASK_SEARCH_PRIVATE_SHELL_MIGRATION_SQL = `
DROP TABLE IF EXISTS temp.orvlet_0013_storage_mode;
CREATE TEMP TABLE orvlet_0013_storage_mode AS
  SELECT key, value, updated_at FROM task_storage_setting WHERE key = 'mode';
DELETE FROM task_storage_setting WHERE key = 'mode';

UPDATE tasks SET searchable_text = ''
WHERE searchable_text LIKE '!!%' OR searchable_text LIKE '%' || char(10) || '!!%';

UPDATE tasks SET sealed_text = NULL WHERE sealed_text IS NOT NULL;

INSERT INTO task_storage_setting (key, value, updated_at)
  SELECT key, value, updated_at FROM orvlet_0013_storage_mode;
DROP TABLE orvlet_0013_storage_mode;
`;
