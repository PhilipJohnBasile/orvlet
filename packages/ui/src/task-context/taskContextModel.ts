import type { ConversationRow, ConversationRowTarget } from "@orvlet/shared/orvlet-protocol-v4";

export interface TaskContextScope {
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string;
  sessionId: string | null;
}

export function taskContextScopeKey(scope: TaskContextScope): string {
  return JSON.stringify([scope.remoteSessionId ?? null, scope.workspaceIdentity?.trim() || scope.workspacePath, scope.sessionId]);
}

export interface TaskContextSource {
  ref: string;
  previewRef?: string;
  fileName: string;
  mime: string;
  bytes: number;
  target?: ConversationRowTarget;
  attachmentIndex: number;
}

/** The conversation projection remains the source of truth; this list is a view of loaded rows. */
export function collectTaskContextSources(rows: readonly ConversationRow[]): TaskContextSource[] {
  const sources: TaskContextSource[] = [];
  const seen = new Set<string>();
  for (const row of [...rows].reverse()) {
    if (row.kind !== "userInput") continue;
    for (const [attachmentIndex, attachment] of (row.attachments ?? []).entries()) {
      if (!attachment.ref || seen.has(attachment.ref)) continue;
      seen.add(attachment.ref);
      sources.push({ ...attachment, ...(row.entityId ? { target: { rowId: row.rowId, entityId: row.entityId } } : {}), attachmentIndex });
    }
  }
  return sources;
}

export interface TaskContextChangeTurn {
  target: ConversationRowTarget;
  additions: number;
  deletions: number;
  files: number;
}

export interface TaskContextChangedFile {
  path: string;
  added: number;
  removed: number;
}

export interface TaskContextChangeTotals {
  fileCount: number;
  added: number;
  removed: number;
  files: TaskContextChangedFile[];
}

/**
 * Recorded file changes live in the conversation projection (turnHeader.fileChanges);
 * task meta carries no reliably written changeSummary. Reverted turns are excluded.
 */
export function collectTaskContextChangeTurns(rows: readonly ConversationRow[]): TaskContextChangeTurn[] {
  const turns: TaskContextChangeTurn[] = [];
  for (const row of rows) {
    if (row.kind !== "turnHeader" || !row.fileChanges || !row.entityId) continue;
    if (row.fileChanges.state === "reverted") continue;
    if (row.fileChanges.files <= 0) continue;
    turns.push({
      target: { rowId: row.rowId, entityId: row.entityId },
      additions: row.fileChanges.additions,
      deletions: row.fileChanges.deletions,
      files: row.fileChanges.files,
    });
  }
  return turns;
}

/** Aggregates per-turn file items by path; header totals are the fallback when a turn has no items. */
export function aggregateTaskContextChanges(
  turns: readonly TaskContextChangeTurn[],
  itemsByTurnKey: ReadonlyMap<string, readonly { path: string; additions: number; deletions: number }[]>,
): TaskContextChangeTotals {
  const byPath = new Map<string, TaskContextChangedFile>();
  let unitemizedFiles = 0;
  let added = 0;
  let removed = 0;
  for (const turn of turns) {
    const items = itemsByTurnKey.get(`${turn.target.rowId}:${turn.target.entityId}`);
    if (!items || items.length === 0) {
      unitemizedFiles += turn.files;
      added += turn.additions;
      removed += turn.deletions;
      continue;
    }
    for (const item of items) {
      added += item.additions;
      removed += item.deletions;
      const existing = byPath.get(item.path);
      if (existing) {
        existing.added += item.additions;
        existing.removed += item.deletions;
      } else {
        byPath.set(item.path, { path: item.path, added: item.additions, removed: item.deletions });
      }
    }
  }
  const files = [...byPath.values()].sort((left, right) => left.path.localeCompare(right.path));
  return { fileCount: files.length + unitemizedFiles, added, removed, files };
}

export function summarizeTaskContextWorkers(
  running: readonly { status: string }[],
  completed: readonly { status: string }[],
  endedTotal: number,
) {
  return {
    working: running.filter((item) => item.status === "running").length,
    waiting: running.filter((item) => item.status === "waiting" || item.status === "blocked").length,
    done: completed.filter((item) => item.status === "success").length,
    failed: completed.filter((item) => item.status === "failed").length,
    cancelled: completed.filter((item) => item.status === "cancelled").length,
    lost: completed.filter((item) => item.status === "lost").length,
    ended: endedTotal,
    hasMore: endedTotal > completed.length,
  };
}
