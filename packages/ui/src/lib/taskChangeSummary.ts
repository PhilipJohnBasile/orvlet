import type {
  OrvletPersistedFileChange,
  OrvletTaskChangeSummary,
  OrvletTaskChangedFileSummary,
  OrvletTaskMeta,
} from "@orvlet/shared";
import { computeLineChangeStat } from "@orvlet/shared";
import { getPathLeaf } from "@/lib/path.js";

interface TaskChangeSummaryIntl {
  formatMessage: (desc: { id: string }, values?: Record<string, string>) => string;
}

interface AggregatedFileChange {
  path: string;
  originalContent: string | null;
  finalContent: string;
  writeCount: number;
  lastTurnIndex: number;
}

function trimTrailingSeparators(path: string): string {
  return path.replace(/[\\/]+$/, "");
}

export function getTaskChangeSummary(
  task: Pick<OrvletTaskMeta, "changeSummary"> | null | undefined,
): OrvletTaskChangeSummary | null {
  if (!task?.changeSummary || task.changeSummary.files.length === 0) {
    return null;
  }

  return task.changeSummary;
}

function formatTaskChangeStats(
  summary: OrvletTaskChangeSummary,
  intl: TaskChangeSummaryIntl,
): string {
  return intl.formatMessage(
    { id: "taskList.changeStats" },
    {
      added: String(summary.added),
      removed: String(summary.removed),
    },
  );
}

export function formatTaskTitleWithChanges(
  title: string,
  summary: OrvletTaskChangeSummary | null,
  intl: TaskChangeSummaryIntl,
): string {
  if (!summary) {
    return title;
  }

  return `${title} (${formatTaskChangeStats(summary, intl)})`;
}

export function toWorkspaceRelativePath(workspacePath: string, filePath: string): string {
  const normalizedWorkspacePath = trimTrailingSeparators(workspacePath.replace(/\\/g, "/"));
  const normalizedFilePath = filePath.replace(/\\/g, "/");

  if (normalizedFilePath === normalizedWorkspacePath) {
    return getPathLeaf(filePath);
  }

  const exactPrefix = `${normalizedWorkspacePath}/`;
  if (normalizedFilePath.startsWith(exactPrefix)) {
    return normalizedFilePath.slice(exactPrefix.length) || getPathLeaf(filePath);
  }

  // Windows The routes may not be consistent in the size of the scripts under different sources, here it is done once only for comparative downward matching.
  const caseInsensitivePrefix = exactPrefix.toLowerCase();
  if (normalizedFilePath.toLowerCase().startsWith(caseInsensitivePrefix)) {
    return normalizedFilePath.slice(exactPrefix.length) || getPathLeaf(filePath);
  }

  return normalizedFilePath;
}

export function buildTaskChangeSummary(
  fileChanges: readonly OrvletPersistedFileChange[] | undefined,
): OrvletTaskChangeSummary | null {
  if (!fileChanges || fileChanges.length === 0) {
    return null;
  }

  const changedFileMap = new Map<string, AggregatedFileChange>();

  for (const turn of fileChanges) {
    for (const snapshot of turn.snapshots) {
      const existing = changedFileMap.get(snapshot.path);
      if (existing) {
        existing.finalContent = snapshot.afterContent;
        existing.writeCount += snapshot.writeCount;
        existing.lastTurnIndex = turn.turnIndex;
        continue;
      }

      changedFileMap.set(snapshot.path, {
        path: snapshot.path,
        originalContent: snapshot.beforeContent,
        finalContent: snapshot.afterContent,
        writeCount: snapshot.writeCount,
        lastTurnIndex: turn.turnIndex,
      });
    }
  }

  if (changedFileMap.size === 0) {
    return null;
  }

  let added = 0;
  let removed = 0;
  const files: OrvletTaskChangedFileSummary[] = Array.from(changedFileMap.values())
    .map((file) => {
      const fileStat = computeLineChangeStat(file.originalContent, file.finalContent);
      added += fileStat.added;
      removed += fileStat.removed;
      return {
        path: file.path,
        added: fileStat.added,
        removed: fileStat.removed,
        writeCount: file.writeCount,
        lastTurnIndex: file.lastTurnIndex,
      };
    })
    .sort((left, right) => left.path.localeCompare(right.path));

  return {
    fileCount: files.length,
    added,
    removed,
    files,
  };
}

export function buildTurnChangeSummary(
  turn: OrvletPersistedFileChange | null | undefined,
): OrvletTaskChangeSummary | null {
  if (!turn || turn.snapshots.length === 0) {
    return null;
  }

  // Callers need to strictly show only the current round of the document summary.
  // Here, the single round summary is calculated to be independent helper, Only from the current round of revision,
  // Avoid any task/session When the level gathering errors enter, the historical round documentation is presented together.
  const filesByPath = new Map<
    string,
    {
      beforeContent: string | null;
      afterContent: string;
      writeCount: number;
    }
  >();

  for (const snapshot of turn.snapshots) {
    const existing = filesByPath.get(snapshot.path);
    if (existing) {
      existing.afterContent = snapshot.afterContent;
      existing.writeCount += snapshot.writeCount;
      continue;
    }

    filesByPath.set(snapshot.path, {
      beforeContent: snapshot.beforeContent,
      afterContent: snapshot.afterContent,
      writeCount: snapshot.writeCount,
    });
  }

  let added = 0;
  let removed = 0;
  const files: OrvletTaskChangedFileSummary[] = Array.from(filesByPath.entries())
    .map(([path, snapshot]) => {
      const fileStat = computeLineChangeStat(snapshot.beforeContent, snapshot.afterContent);
      added += fileStat.added;
      removed += fileStat.removed;
      return {
        path,
        added: fileStat.added,
        removed: fileStat.removed,
        writeCount: snapshot.writeCount,
        lastTurnIndex: turn.turnIndex,
      };
    })
    .sort((left, right) => left.path.localeCompare(right.path));

  return {
    fileCount: files.length,
    added,
    removed,
    files,
  };
}

/**
 * from fileChanges Built in rounds per-turn The document changes the summary.
 * used in each section assistant The message below shows the file changes in the round.
 */
export function buildPerTurnChangeSummaries(
  fileChanges: readonly OrvletPersistedFileChange[] | undefined,
): Map<number, OrvletTaskChangeSummary> {
  const result = new Map<number, OrvletTaskChangeSummary>();
  if (!fileChanges || fileChanges.length === 0) {
    return result;
  }

  for (const turn of fileChanges) {
    const summary = buildTurnChangeSummary(turn);
    if (!summary) {
      continue;
    }

    result.set(turn.turnIndex, summary);
  }

  return result;
}
