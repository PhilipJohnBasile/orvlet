import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import {
  SESSION_TASK_TYPES,
  type ClaimLegacySessionWorkspaceInput,
  type CreateSessionInput,
  type FileDiff,
  type ListSessionsInput,
  type RepairLegacyRemoteSessionWorkspaceInput,
  type RepairRemoteSessionPathsInput,
  type SessionId,
  type SessionInfo,
  type SessionRevert,
  type UpdateSessionInput,
  type SessionTaskType,
} from "@orvlet/contracts";
import { decodeSessionRow } from "../codecs.js";
import { encodeJson } from "../json.js";
import { sealContent } from "../content-cipher.js";
import type { SessionRow } from "../rows.js";

export function createSession(
  db: DatabaseSync,
  input: CreateSessionInput,
): SessionInfo {
  const now = Date.now();
  const timeCreated = input.time?.created ?? now;
  const timeUpdated = input.time?.updated ?? timeCreated;

  db
    .prepare(
      `
      insert into session (
        id, project_id, workspace_id, parent_id, trace_id, origin, task_type, slug, directory, path,
        title, title_source, title_message_id, version,
        -- share_url is an inert historical column (hosted publishing): new rows store NULL, nothing updates it.
        share_url, summary_additions, summary_deletions, summary_files, summary_diffs,
        revert, permission, time_created, time_updated, time_title_updated,
        time_compacting, time_archived
      ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, null, null, null, null, null, null, ?, ?, ?, ?, null, null)
      on conflict(id) do update set
        project_id = excluded.project_id,
        workspace_id = excluded.workspace_id,
        parent_id = excluded.parent_id,
        trace_id = coalesce(session.trace_id, excluded.trace_id),
        task_type = excluded.task_type,
        slug = excluded.slug,
        directory = excluded.directory,
        path = excluded.path,
        title = excluded.title,
        title_source = excluded.title_source,
        title_message_id = excluded.title_message_id,
        version = excluded.version,
        permission = coalesce(excluded.permission, session.permission),
        time_title_updated = excluded.time_title_updated,
        time_updated = excluded.time_updated
      `,
    )
    .run(
      input.id,
      input.projectID,
      input.workspaceID ?? null,
      input.parentID ?? null,
      input.traceID ?? null,
      input.origin ?? "app",
      input.taskType ?? "interactive",
      input.slug,
      input.directory,
      input.path ?? null,
      sealContent(db, "session", "title", [input.id], input.title),
      input.titleSource ?? "first_input",
      input.titleMessageID ?? null,
      input.version,
      encodeJson(input.permission),
      timeCreated,
      timeUpdated,
      input.titleSource || input.titleMessageID ? timeUpdated : null,
    );

  return mustGetSession(db, input.id);
}

export async function updateSession(
  db: DatabaseSync,
  input: UpdateSessionInput,
): Promise<SessionInfo> {
  const current = await getSession(db, input.id);
  if (!current) {
    throw new Error(`Session not found: ${input.id}`);
  }

  const summary =
    input.summary === undefined
      ? {
          additions: current.summaryAdditions,
          deletions: current.summaryDeletions,
          files: current.summaryFiles,
          diffs: current.summaryDiffs,
        }
      : input.summary;
  const now = Date.now();
  if (
    input.title !== undefined &&
    input.expectedTitleSources &&
    input.expectedTitleSources.length > 0 &&
    !input.expectedTitleSources.includes(current.titleSource ?? "first_input")
  ) {
    return current;
  }
  const titleChanged = input.title !== undefined && input.title !== current.title;
  const nextTitleSource = input.titleSource ?? current.titleSource ?? "first_input";

  db
    .prepare(
      `
      update session set
        directory = ?,
        path = ?,
        title = ?,
        title_source = ?,
        title_message_id = ?,
        summary_additions = ?,
        summary_deletions = ?,
        summary_files = ?,
        summary_diffs = ?,
        revert = ?,
        permission = ?,
        time_title_updated = ?,
        time_compacting = ?,
        time_archived = ?,
        -- The path of self-healing may carry and read the old time before reading, and cannot return to the real activity time.
        time_updated = max(time_updated, ?)
      where id = ?
      `,
    )
    .run(
      input.directory ?? current.directory,
      input.path === undefined ? (current.path ?? null) : input.path,
      sealContent(db, "session", "title", [input.id], input.title ?? current.title),
      nextTitleSource,
      input.titleMessageID === undefined
        ? (current.titleMessageID ?? null)
        : input.titleMessageID,
      summary === null ? null : (summary.additions ?? null),
      summary === null ? null : (summary.deletions ?? null),
      summary === null ? null : (summary.files ?? null),
      summary === null ? null : encodeJson(summary.diffs),
      input.revert === undefined ? encodeJson(current.revert) : encodeJson(input.revert),
      input.permission === undefined ? encodeJson(current.permission) : encodeJson(input.permission),
      titleChanged || input.titleSource !== undefined || input.titleMessageID !== undefined
        ? now
        : (current.time.titleUpdated ?? null),
      input.timeCompacting === undefined ? (current.time.compacting ?? null) : input.timeCompacting,
      input.timeArchived === undefined ? (current.time.archived ?? null) : input.timeArchived,
      input.timeUpdated ?? now,
      input.id,
    );

  return mustGetSession(db, input.id);
}

export function getSession(
  db: DatabaseSync,
  sessionID: SessionId,
): SessionInfo | null {
  const row = db.prepare("select * from session where id = ?").get(sessionID) as
    | SessionRow
    | undefined;
  return row ? decodeSessionRow(row) : null;
}

const TRIMMED_WORKSPACE_ID_SQL =
  "nullif(trim(workspace_id, ' ' || char(9) || char(10) || char(13)), '')";
const CANONICAL_WORKSPACE_IDENTITY_SQL =
  `coalesce(${TRIMMED_WORKSPACE_ID_SQL}, nullif(path, ''), directory)`;

export async function listSessions(
  db: DatabaseSync,
  input: ListSessionsInput = {},
): Promise<SessionInfo[]> {
  const clauses: string[] = [];
  const values: SQLInputValue[] = [];

  if (input.traceID) {
    clauses.push("trace_id = ?");
    values.push(input.traceID);
  }

  if (input.projectID) {
    clauses.push("project_id = ?");
    values.push(input.projectID);
  }

  if (input.workspaceID !== undefined) {
    const normalizedWorkspaceID = input.workspaceID === null ? "" : input.workspaceID.trim();
    if (normalizedWorkspaceID.length === 0) {
      if (input.directory) {
        clauses.push(`${CANONICAL_WORKSPACE_IDENTITY_SQL} = ?`);
        values.push(input.directory);
      } else {
        clauses.push(`${TRIMMED_WORKSPACE_ID_SQL} is null`);
      }
    } else if (input.directory && normalizedWorkspaceID !== input.directory) {
      clauses.push(`${TRIMMED_WORKSPACE_ID_SQL} = ?`);
      values.push(normalizedWorkspaceID);
    } else {
      clauses.push(`${CANONICAL_WORKSPACE_IDENTITY_SQL} = ?`);
      values.push(normalizedWorkspaceID);
    }
  }

  if (input.directory) {
    clauses.push("directory = ?");
    values.push(input.directory);
  }

  if (input.path !== undefined) {
    if (input.path.length === 0) {
      clauses.push("(path is null or path = '')");
    } else {
      clauses.push("(path = ? or path like ?)");
      values.push(input.path, `${input.path}/%`);
    }
  }

  if (input.roots) {
    clauses.push("parent_id is null");
  }

  const taskTypes = normalizeSessionTaskTypes(input.taskTypes);
  if (taskTypes.length > 0) {
    clauses.push(`task_type in (${taskTypes.map(() => "?").join(", ")})`);
    values.push(...taskTypes);
  }

  if (!input.includeArchived) {
    clauses.push("time_archived is null");
  }

  const where = clauses.length > 0 ? `where ${clauses.join(" and ")}` : "";
  const limitValue = input.limit && input.limit > 0 ? input.limit : undefined;
  const limit = limitValue === undefined ? "" : " limit ?";
  if (limitValue !== undefined) {
    values.push(limitValue);
  }
  const rows = db
    .prepare(`select * from session ${where} order by time_updated desc, id desc${limit}`)
    .all(...values) as unknown as SessionRow[];
  return rows.map(decodeSessionRow);
}

export function claimLegacySessionWorkspace(
  db: DatabaseSync,
  input: ClaimLegacySessionWorkspaceInput,
): number {
  const sessionIDs = [...new Set(input.sessionIDs)];
  if (sessionIDs.length === 0) return 0;
  // 3.3.6 of SSH/WSL session no workspace_id, 3.4 sessions-index Again in full
  // identity Strictly query, post-updated history tasks are not visible. here only recognizes host tasks-index Precision given
  // taskId allowlist, and the real catalogue and NULL identity, It cannot be degraded to a mass recognition according to the path.
  const result = db
    .prepare(
      `update session
       set workspace_id = ?
       where workspace_id is null
         and directory = ?
         and id in (${sessionIDs.map(() => "?").join(", ")})`,
    )
    .run(input.workspaceID, input.directory, ...sessionIDs);
  return Number(result.changes);
}

export function repairLegacyRemoteSessionWorkspace(
  db: DatabaseSync,
  input: RepairLegacyRemoteSessionWorkspaceInput,
): boolean {
  // 3.4.2 the WSL identity When the production path is implemented, the production path may be first path.resolve
  // to the real cwd The back. only on the list session And the full old directory is precisely migrated, prohibiting obscure search or mass recognition.
  const result = db
    .prepare(
      `update session
       set project_id = ?, workspace_id = ?, directory = ?, path = ?
       where id = ?
         and workspace_id is null
         and directory = ?
         and (path is null or path = ?)`,
    )
    .run(
      input.projectID,
      input.workspaceID,
      input.workspacePath,
      input.workspacePath,
      input.sessionID,
      input.legacyWorkspaceDirectory,
      input.legacyWorkspaceDirectory,
    );
  return Number(result.changes) === 1;
}

export function repairRemoteSessionPaths(
  db: DatabaseSync,
  input: RepairRemoteSessionPathsInput,
): boolean {
  // The road has recovered the whole field updateSession, Read the title, permissions, rolls and
  // The archive state is covered to the new value of the combination. Maintenance migration only has the path fields and is done with the old path CAS.
  const result = db
    .prepare(
      `update session
       set directory = ?, path = ?, time_updated = max(time_updated, ?)
       where id = ?
         and workspace_id = ?
         and directory = ?
         and ((? is null and path is null) or path = ?)`,
    )
    .run(
      input.directory,
      input.path,
      input.timeUpdated,
      input.sessionID,
      input.workspaceID,
      input.expectedDirectory,
      input.expectedPath,
      input.expectedPath,
    );
  return Number(result.changes) === 1;
}

export async function setRevert(
  db: DatabaseSync,
  input: {
    sessionID: SessionId;
    revert: SessionRevert;
    summary?: { additions: number; deletions: number; files: number; diffs?: FileDiff[] };
  },
): Promise<void> {
  await updateSession(db, {
    id: input.sessionID,
    revert: input.revert,
    summary: input.summary
      ? {
          additions: input.summary.additions,
          deletions: input.summary.deletions,
          files: input.summary.files,
          diffs: input.summary.diffs,
        }
      : undefined,
  });
}

export async function clearRevert(db: DatabaseSync, sessionID: SessionId): Promise<void> {
  await updateSession(db, {
    id: sessionID,
    revert: null,
    summary: null,
  });
}

export function touchSession(db: DatabaseSync, sessionID: SessionId, timeUpdated: number): void {
  db
    .prepare("update session set time_updated = max(time_updated, ?) where id = ?")
    .run(timeUpdated, sessionID);
}

function normalizeSessionTaskTypes(taskTypes: readonly SessionTaskType[] | undefined): string[] {
  if (!taskTypes || taskTypes.length === 0) return [];
  const valid = new Set<string>(SESSION_TASK_TYPES);
  return [...new Set(taskTypes.filter((taskType) => valid.has(taskType)))];
}

function mustGetSession(db: DatabaseSync, sessionID: SessionId): SessionInfo {
  const session = getSession(db, sessionID);
  if (!session) {
    throw new Error(`Session not found after write: ${sessionID}`);
  }
  return session;
}
