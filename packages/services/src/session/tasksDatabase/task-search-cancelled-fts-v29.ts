// Frozen once released: this SQL text is the checksum input of migration
// "0029_task_search_cancelled_fts_latency" (specs/runtime-scaling.md, row 3302).
// Changing a single byte makes every database that already applied it fail with checksum_mismatch;
// add a new migration instead.
//
// Adds partial expression indexes covering workspace, filter predicates, recency sort order, and
// normalized `$.gitBranch` so `SearchSessions` and command-palette `#` searches never scan main
// `tasks` B-tree overflow pages across large transcripts, and configures incremental FTS5 segment
// merging so immediate cancelled-run (`status = 'stopped'`) flushes avoid crisis-merge stalls.
export const TASK_SEARCH_CANCELLED_FTS_LATENCY_MIGRATION_SQL = `
CREATE INDEX IF NOT EXISTS idx_tasks_provider_branch_search
  ON tasks(
    workspace_key,
    provider,
    updated_at DESC,
    created_at DESC,
    task_id DESC,
    LOWER(CASE WHEN json_valid(meta_json) THEN json_extract(meta_json, '$.gitBranch') END)
  )
  WHERE deleted = 0;

CREATE INDEX IF NOT EXISTS idx_tasks_palette_branch_search
  ON tasks(
    workspace_key,
    archived,
    pinned,
    updated_at DESC,
    created_at DESC,
    task_id DESC,
    LOWER(CASE WHEN json_valid(meta_json) THEN json_extract(meta_json, '$.gitBranch') END)
  )
  WHERE deleted = 0;

INSERT INTO tasks_search_fts(tasks_search_fts, rank) VALUES ('automerge', 8);
INSERT INTO tasks_search_fts(tasks_search_fts, rank) VALUES ('crisismerge', 64);
`;
