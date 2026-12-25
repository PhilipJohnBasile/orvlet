// Review pane scopes (specs/review-and-diff.md, "Scopes"): one selected commit, the branch against a
// chosen base, and the agent's last turn, as read-only datasets whose file diffs are already loaded.
// Pure functions; the hooks in useReviewScopes.ts read the Host and the task's conversation.
import type { GitChangeSectionId, GitChangeSourceId, RevisionReviewDiff } from "@orvlet/shared";
import type { ConversationRow, TurnHeaderRow, V4ConversationFileChangesResult } from "@orvlet/shared/orvlet-protocol-v4";
import type { GitPaneDataset, GitPaneFileChange } from "@/hooks/useGitRepository.js";
import { joinFilePath } from "@/lib/path.js";
import { toWorkspaceRelativePath } from "@/lib/taskChangeSummary.js";

export type TurnFileChangeItem = V4ConversationFileChangesResult["items"][number];

/** A unified patch from a turn's recorded hunks (lines already carry their ' ', '+' or '-'). */
export function formatTurnFileChangePatch(path: string, patches: TurnFileChangeItem["patches"]): string {
  if (patches.length === 0) return "";
  const lines = [`--- a/${path}`, `+++ b/${path}`];
  for (const patch of patches) {
    lines.push(`@@ -${patch.oldStart},${patch.oldLines} +${patch.newStart},${patch.newLines} @@`, ...patch.lines);
  }
  return lines.join("\n");
}

function sortByPath(changes: GitPaneFileChange[]): GitPaneFileChange[] {
  return changes.sort((left, right) => left.workspaceRelativePath.localeCompare(right.workspaceRelativePath));
}

function dataset(
  id: GitChangeSourceId,
  section: GitChangeSectionId,
  changes: GitPaneFileChange[],
  comparisonLabel: string | null,
  comparisonBase: string | null = null,
): GitPaneDataset {
  return {
    id,
    readonly: true,
    sections: changes.length > 0 ? [{ id: section, changes: sortByPath(changes) }] : [],
    comparisonLabel,
    comparisonBase,
    turnIndex: null,
  };
}

/** One commit (`commit`) or the branch against a chosen base (`branch`) from `getRevisionReviewDiff`. */
export function revisionDiffToDataset(
  sourceId: "commit" | "branch",
  workspacePath: string,
  diff: RevisionReviewDiff,
): GitPaneDataset {
  const changes = diff.files.map<GitPaneFileChange>((file) => ({
    path: joinFilePath(workspacePath, file.path),
    repoRelativePath: file.path,
    workspaceRelativePath: file.path,
    kind:
      file.kind === "added" || file.kind === "copied"
        ? "added"
        : file.kind === "deleted"
          ? "deleted"
          : file.kind === "renamed"
            ? "renamed"
            : "modified",
    section: "branch",
    added: file.added,
    removed: file.removed,
    isStaged: false,
    isUntracked: false,
    isConflicted: false,
    diff: {
      path: joinFilePath(workspacePath, file.path),
      availability: file.patch ? "patch" : file.binary ? "binary" : "unavailable",
      patch: file.patch ?? null,
      beforeContent: null,
      afterContent: null,
      summary: null,
    },
  }));
  return dataset(
    sourceId,
    "branch",
    changes,
    diff.label,
    sourceId === "branch" ? `${diff.baseRef} (${diff.baseCommit.slice(0, 7)})` : diff.baseRef,
  );
}

/** The last agent turn of the projection (control-only turns such as workflow launches are skipped). */
export function findLastAgentTurn(rows: readonly ConversationRow[]): TurnHeaderRow | null {
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const row = rows[index];
    if (row?.kind !== "turnHeader" || !row.entityId) continue;
    if (row.executionKind === "controlOnly") continue;
    return row;
  }
  return null;
}

function folderName(folder: string): string {
  return folder.split(/[\\/]/u).filter(Boolean).pop() ?? folder;
}

/**
 * The file's path for display: relative to the main folder, or `<folder name>/<path>` for a file in
 * another folder of a multi-folder project (specs/multi-folder-projects.md). The longest matching
 * folder wins; other paths stay as they are.
 */
export function displayPathInFolders(workspacePath: string, folders: readonly string[], path: string): string {
  const normalized = path.replace(/\\/gu, "/");
  const inside = (folder: string) => {
    const root = folder.replace(/\\/gu, "/").replace(/\/+$/u, "");
    return normalized === root || normalized.startsWith(`${root}/`);
  };
  const match = [...folders].filter(inside).sort((left, right) => right.length - left.length)[0];
  if (!match || match === workspacePath) return toWorkspaceRelativePath(workspacePath, path);
  return `${folderName(match)}/${toWorkspaceRelativePath(match, path)}`;
}

/** Added/removed lines of a folder's uncommitted changes (staged and unstaged). Pure. */
export function sumChangeLines(changes: ReadonlyArray<{ added: number; removed: number }>): { added: number; removed: number } {
  return changes.reduce((total, change) => ({ added: total.added + change.added, removed: total.removed + change.removed }), { added: 0, removed: 0 });
}

/**
 * The last turn's recorded file changes, one entry per file with its patch. In a multi-folder
 * project every folder's files are listed together (the turn is the task's, not one repository's).
 */
export function lastTurnItemsToDataset(
  workspacePath: string,
  items: readonly TurnFileChangeItem[],
  label: string | null,
  folders: readonly string[] = [workspacePath],
  shell?: "tracked" | "unavailable",
): GitPaneDataset {
  const shellFiles = items.filter((item) => item.origin === "shell").length;
  // The label says what the list covers: shell-made files are included, or are not tracked.
  const scopeLabel =
    label === null
      ? null
      : shellFiles > 0
        ? `${label}, including ${shellFiles} ${shellFiles === 1 ? "file" : "files"} changed by shell commands`
        : shell === "unavailable"
          ? `${label} (shell edits not tracked)`
          : label;
  const changes = items.map<GitPaneFileChange>((item) => {
    const relative = displayPathInFolders(workspacePath, folders, item.path);
    const patch = formatTurnFileChangePatch(relative, item.patches);
    return {
      path: item.path,
      repoRelativePath: relative,
      workspaceRelativePath: relative,
      kind: item.additions > 0 && item.deletions === 0 && item.patches[0]?.oldLines === 0 ? "added" : "modified",
      section: "last-turn",
      ...(item.origin === "shell" ? { origin: "shell" as const } : {}),
      added: item.additions,
      removed: item.deletions,
      isStaged: false,
      isUntracked: false,
      isConflicted: false,
      diff: {
        path: item.path,
        availability: patch ? "patch" : "unavailable",
        patch: patch || null,
        beforeContent: null,
        afterContent: null,
        summary: null,
      },
    };
  });
  return dataset("last-turn", "last-turn", changes, scopeLabel);
}

/** The Host's error for a commit or base that no longer exists (after a rebase or reset). */
export function isVanishedScopeError(message: string): boolean {
  return /is not a branch or commit in this repository/u.test(message);
}

/** Shown once per failing streak when a refresh of a chosen scope fails for another reason. */
export const SCOPE_KEPT_NOTICE = "Could not refresh this scope. Showing the last good list.";
