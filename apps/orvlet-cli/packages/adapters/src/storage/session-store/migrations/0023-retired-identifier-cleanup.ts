// Frozen once released: the runner verifies this SQL text by checksum, so it must never change; add a new
// migration instead. It rewrites identifiers stored under the product's pre-rename spelling, which the readers
// no longer accept (specs/orvlet-identity.md, "One-time data migration"):
// - sessions in the old conversation workspace (`<base>/.zcode/workspace/...`, whose data root the earlier
//   adoption renamed to `.orvlet`) move to the same path under `.orvlet`, with their project id, input
//   history, workflow working directories and, when no session stays on the old project id, its
//   permissions and project-scoped local settings. Only sessions without a workspace id move; a project id
//   truncated before the old segment keeps its value;
// - a `zcode` key directly under `_meta` or `data` in stored message, part and session-entry JSON becomes
//   `orvlet`, unless an `orvlet` sibling exists (every such key in a row, with its value unchanged);
// - the stored agent name `zcode-agent` becomes `orvlet-agent`.
// Invalid JSON never blocks startup: json_valid guards every JSON function.

const OLD_PROJECT_SEGMENT = "-.zcode-workspace-";
const NEW_PROJECT_SEGMENT = "-.orvlet-workspace-";

function movedPath(expression: string): string {
  return `replace(replace(${expression}, '/.zcode/workspace/', '/.orvlet/workspace/'), '\\.zcode\\workspace\\', '\\.orvlet\\workspace\\')`;
}

/** `proj_` plus the first 80 characters of the directory slug; only the old segment changes. */
function movedProjectId(expression: string): string {
  return `CASE WHEN instr(${expression}, '${OLD_PROJECT_SEGMENT}') > 0
    THEN 'proj_' || substr(replace(substr(${expression}, 6), '${OLD_PROJECT_SEGMENT}', '${NEW_PROJECT_SEGMENT}'), 1, 80)
    ELSE ${expression} END`;
}

const MOVABLE_SESSION = `(workspace_id IS NULL OR workspace_id = '') AND ${movedPath("directory")} <> directory`;

/** Sessions this migration moves, with their project ids before and after. */
const MOVED_SESSIONS = `
  SELECT id, project_id AS old_id, ${movedProjectId("project_id")} AS new_id FROM session
  WHERE ${MOVABLE_SESSION}`;

/** Project-level rows move only when no session stays behind on the old project id. */
const MOVED_PROJECTS = `
  SELECT DISTINCT old_id, new_id FROM retired_identifier_moved_session AS moved
  WHERE NOT EXISTS (
    SELECT 1 FROM session
    WHERE session.project_id = moved.old_id
      AND session.id NOT IN (SELECT id FROM retired_identifier_moved_session)
  )`;

/** The first `zcode` key directly under `_meta` or `data` in `json` that has no `orvlet` sibling. */
function nextLegacyKey(json: string): string {
  return `
  FROM json_tree(${json}) AS legacy
  JOIN json_tree(${json}) AS parent ON parent.id = legacy.parent
  WHERE legacy.key = 'zcode' AND parent.key IN ('_meta', 'data')
    AND NOT EXISTS (
      SELECT 1 FROM json_tree(${json}) AS sibling
      WHERE sibling.parent = legacy.parent AND sibling.key = 'orvlet'
    )`;
}

/**
 * Renames every eligible key in each row: the recursive query renames one key per step until none is
 * left. The value is moved as its own JSON text (`->`), so booleans stay booleans and numbers keep
 * their stored digits.
 */
function renameLegacyMetadataKeys(table: string): string {
  return `
WITH RECURSIVE renamed(row_id, data, step) AS (
  SELECT rowid, data, 0 FROM ${table}
  WHERE instr(data, '"zcode"') > 0 AND json_valid(data)
  UNION ALL
  SELECT renamed.row_id, (
    SELECT json_set(
      json_remove(renamed.data, legacy.fullkey),
      legacy.path || '.orvlet',
      json(renamed.data -> legacy.fullkey)
    )
    ${nextLegacyKey("renamed.data")}
    ORDER BY legacy.id LIMIT 1
  ), renamed.step + 1
  FROM renamed
  WHERE renamed.step < 10000 AND EXISTS (SELECT 1 ${nextLegacyKey("renamed.data")})
)
UPDATE ${table} SET data = (
  SELECT renamed.data FROM renamed WHERE renamed.row_id = ${table}.rowid ORDER BY renamed.step DESC LIMIT 1
)
WHERE rowid IN (SELECT row_id FROM renamed WHERE step > 0);`;
}

export const RETIRED_IDENTIFIER_CLEANUP_MIGRATION_SQL = `
create temp table retired_identifier_moved_session as ${MOVED_SESSIONS};
create temp table retired_identifier_moved_project as ${MOVED_PROJECTS};

update input_history
set project_id = (select new_id from retired_identifier_moved_session where id = input_history.session_id)
where session_id in (select id from retired_identifier_moved_session)
  and project_id = (select old_id from retired_identifier_moved_session where id = input_history.session_id);

update input_history
set project_id = (select new_id from retired_identifier_moved_project where old_id = input_history.project_id)
where session_id is null and project_id in (select old_id from retired_identifier_moved_project);

update permission
set project_id = (select new_id from retired_identifier_moved_project where old_id = permission.project_id)
where project_id in (select old_id from retired_identifier_moved_project)
  and not exists (
    select 1 from permission as existing
    where existing.project_id = (select new_id from retired_identifier_moved_project where old_id = permission.project_id)
  );

update local_setting
set scope_id = (select new_id from retired_identifier_moved_project where old_id = local_setting.scope_id)
where scope = 'project' and scope_id in (select old_id from retired_identifier_moved_project)
  and not exists (
    select 1 from local_setting as existing
    where existing.scope = 'project'
      and existing.scope_id = (select new_id from retired_identifier_moved_project where old_id = local_setting.scope_id)
      and existing.namespace = local_setting.namespace and existing.key = local_setting.key
  );

update session
set directory = ${movedPath("directory")},
  path = case when path is null then null else ${movedPath("path")} end,
  project_id = ${movedProjectId("project_id")}
where id in (select id from retired_identifier_moved_session);

update workflow_run set cwd = ${movedPath("cwd")}
where cwd is not null and ${movedPath("cwd")} <> cwd
  and (parent_session_id is null or parent_session_id in (select id from retired_identifier_moved_session));

update dwf_run set cwd = ${movedPath("cwd")}
where cwd is not null and ${movedPath("cwd")} <> cwd
  and (parent_session_id is null or parent_session_id in (select id from retired_identifier_moved_session));

drop table retired_identifier_moved_project;
drop table retired_identifier_moved_session;
${["message", "part", "session_entry"].map(renameLegacyMetadataKeys).join("\n")}

update message set data = json_set(data, '$.agent', 'orvlet-agent')
where json_valid(data) and json_extract(data, '$.agent') = 'zcode-agent';

update model_usage set agent = 'orvlet-agent' where agent = 'zcode-agent';
`;
