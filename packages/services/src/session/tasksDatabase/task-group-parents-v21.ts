// Frozen once released: existing databases record this migration's checksum.
// specs/nested-collections.md: a collection may sit inside one other collection (one level). A row names the
// child collection and its parent; deleting either collection removes the row, so a child of a deleted collection is
// a top-level collection again. It only adds a table and never touches existing rows.
export const TASK_GROUP_PARENTS_MIGRATION_SQL = `
  CREATE TABLE IF NOT EXISTS task_group_parents (
    group_id TEXT PRIMARY KEY,
    parent_group_id TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    FOREIGN KEY (group_id) REFERENCES task_groups(group_id) ON DELETE CASCADE,
    FOREIGN KEY (parent_group_id) REFERENCES task_groups(group_id) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS idx_task_group_parents_parent ON task_group_parents(parent_group_id);
`;
