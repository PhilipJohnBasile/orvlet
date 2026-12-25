// Frozen once released: this SQL text is the checksum input of migration "0004_retired_identifier_cleanup".
// Changing a single byte makes every database that already applied it fail with checksum_mismatch; add a new
// migration instead. It rewrites identifiers stored under the product's pre-rename spelling, which the readers
// no longer accept (specs/orvlet-identity.md, "One-time data migration"):
// - the agent provider `glm` becomes `orvlet` (column and meta_json);
// - local rows in the old conversation workspace (`<base>/.zcode/workspace/...`, whose data root the earlier
//   adoption renamed to `.orvlet`) move to the same path under `.orvlet`. Only rows whose key is their path
//   (no remote workspace identity) move, and a row whose new key already exists is left where it is. An active
//   off-peak row bound to a session stays where it is when another active row for that session already
//   holds (or also moves to) the new key, since only one may be active per workspace and session.
// Invalid JSON never blocks startup: json_valid guards every JSON function.

/** Rewrite the old conversation-workspace segment of a path, for both separators. */
function movedPath(expression: string): string {
  return `replace(replace(${expression}, '/.zcode/workspace/', '/.orvlet/workspace/'), '\\.zcode\\workspace\\', '\\.orvlet\\workspace\\')`;
}

/** Same rewrite inside JSON text, where a Windows backslash is escaped. */
function movedJsonPath(expression: string): string {
  return `replace(replace(${expression}, '/.zcode/workspace/', '/.orvlet/workspace/'), '\\\\.zcode\\\\workspace\\\\', '\\\\.orvlet\\\\workspace\\\\')`;
}

function inOldWorkspace(expression: string): string {
  return `${movedPath(expression)} <> ${expression}`;
}

function movedMetaJson(expression: string): string {
  return `CASE WHEN json_valid(${expression}) AND json_type(${expression}, '$.workspacePath') = 'text'
    THEN json_set(${expression}, '$.workspacePath', ${movedPath(`json_extract(${expression}, '$.workspacePath')`)})
    ELSE ${expression} END`;
}

export const RETIRED_IDENTIFIER_CLEANUP_MIGRATION_SQL = `
UPDATE tasks SET provider = 'orvlet' WHERE provider = 'glm';
UPDATE tasks SET meta_json = json_set(meta_json, '$.provider', 'orvlet')
WHERE json_valid(meta_json) AND json_extract(meta_json, '$.provider') = 'glm';

UPDATE tasks
SET workspace_key = ${movedPath("workspace_key")},
  workspace_path = ${movedPath("workspace_path")},
  meta_json = ${movedMetaJson("meta_json")}
WHERE workspace_key = workspace_path AND ${inOldWorkspace("workspace_path")}
  AND NOT EXISTS (
    SELECT 1 FROM tasks AS existing
    WHERE existing.workspace_key = ${movedPath("tasks.workspace_key")} AND existing.task_id = tasks.task_id
  );

UPDATE task_group_members
SET workspace_key = ${movedPath("workspace_key")}, workspace_path = ${movedPath("workspace_path")}
WHERE workspace_key = workspace_path AND ${inOldWorkspace("workspace_path")}
  AND NOT EXISTS (
    SELECT 1 FROM task_group_members AS existing
    WHERE existing.workspace_key = ${movedPath("task_group_members.workspace_key")}
      AND existing.task_id = task_group_members.task_id
  );

UPDATE task_group_workspace_bootstraps
SET workspace_key = ${movedPath("workspace_key")}
WHERE ${inOldWorkspace("workspace_key")}
  AND EXISTS (
    SELECT 1 FROM tasks
    WHERE tasks.workspace_key = ${movedPath("task_group_workspace_bootstraps.workspace_key")}
      AND tasks.workspace_key = tasks.workspace_path
  )
  AND NOT EXISTS (
    SELECT 1 FROM task_group_workspace_bootstraps AS existing
    WHERE existing.workspace_key = ${movedPath("task_group_workspace_bootstraps.workspace_key")}
  );

UPDATE task_group_view_node_orders
SET node_key = ${movedJsonPath("node_key")}
WHERE node_type = 'task' AND json_valid(node_key) AND ${movedJsonPath("node_key")} <> node_key
  AND json_valid(${movedJsonPath("node_key")})
  AND EXISTS (
    SELECT 1 FROM tasks
    WHERE tasks.workspace_key = json_extract(${movedJsonPath("task_group_view_node_orders.node_key")}, '$[0]')
      AND tasks.task_id = json_extract(task_group_view_node_orders.node_key, '$[1]')
      AND tasks.workspace_key = tasks.workspace_path
  )
  AND NOT EXISTS (
    SELECT 1 FROM task_group_view_node_orders AS existing
    WHERE existing.node_type = 'task'
      AND existing.node_key = ${movedJsonPath("task_group_view_node_orders.node_key")}
  );

UPDATE automations
SET workspace_key = ${movedPath("workspace_key")}, workspace_path = ${movedPath("workspace_path")}
WHERE workspace_key = workspace_path AND ${inOldWorkspace("workspace_path")};

UPDATE automation_runs
SET workspace_key = ${movedPath("workspace_key")}
WHERE ${inOldWorkspace("workspace_key")}
  AND EXISTS (
    SELECT 1 FROM automations
    WHERE automations.automation_id = automation_runs.automation_id
      AND automations.workspace_key = ${movedPath("automation_runs.workspace_key")}
      AND automations.workspace_key = automations.workspace_path
  );

UPDATE off_peak_tasks
SET workspace_key = ${movedPath("workspace_key")}, workspace_path = ${movedPath("workspace_path")}
WHERE workspace_key = workspace_path AND ${inOldWorkspace("workspace_path")}
  AND NOT (
    session_id IS NOT NULL AND status NOT IN ('completed','failed','cancelled')
    AND EXISTS (
      SELECT 1 FROM off_peak_tasks AS other
      WHERE other.off_peak_task_id <> off_peak_tasks.off_peak_task_id
        AND other.session_id = off_peak_tasks.session_id
        AND other.status NOT IN ('completed','failed','cancelled')
        AND (
          other.workspace_key = ${movedPath("off_peak_tasks.workspace_key")}
          OR (
            other.workspace_key = other.workspace_path
            AND ${movedPath("other.workspace_key")} = ${movedPath("off_peak_tasks.workspace_key")}
            AND other.off_peak_task_id < off_peak_tasks.off_peak_task_id
          )
        )
    )
  );
`;
