// Display rows for the Git pane's changed-file list (specs/change-review.md, row 2218): the flat
// list order, or a folder tree with collapsible folder rows carrying file counts and line totals.
// Pure over the minimal change shape so the grouping is testable without the pane.

export type GitChangeListMode = "list" | "tree";

export interface GitChangeRowSource {
  /** Workspace-relative path (git-style separators), e.g. "src/a/b.ts". */
  workspaceRelativePath: string;
  added: number;
  removed: number;
}

export type GitChangeDisplayRow<TChange extends GitChangeRowSource> =
  | {
      kind: "folder";
      /** Folder path relative to the workspace root, e.g. "src/a" (never empty). */
      folderPath: string;
      /** Last segment of the folder path. */
      name: string;
      /** Indentation depth (0 = top-level folder). */
      depth: number;
      /** Files in this folder's whole subtree. */
      fileCount: number;
      /** Added/removed line totals over this folder's whole subtree. */
      added: number;
      removed: number;
      collapsed: boolean;
    }
  | { kind: "file"; change: TChange; depth: number };

function normalizeRelativePath(path: string): string {
  return path.replace(/\\/gu, "/").replace(/^\.\//u, "").replace(/\/+$/u, "");
}

/** The folder containing a workspace-relative file path, or "" for a root file. */
export function gitChangeFolderOf(workspaceRelativePath: string): string {
  const normalized = normalizeRelativePath(workspaceRelativePath);
  const slash = normalized.lastIndexOf("/");
  return slash < 0 ? "" : normalized.slice(0, slash);
}

function folderDepth(folderPath: string): number {
  return folderPath.split("/").length - 1;
}

function isUnderFolder(path: string, folderPath: string): boolean {
  return path === folderPath || path.startsWith(`${folderPath}/`);
}

/**
 * The rows to render. In list mode every change is a file row in input order. In tree mode,
 * folders (alphabetical) come before root files; each folder row is followed by its subtree
 * (child folders and files, files in input order) unless the folder — or any ancestor — is
 * collapsed.
 */
export function buildGitChangeRows<TChange extends GitChangeRowSource>(
  changes: readonly TChange[],
  options: { mode: GitChangeListMode; collapsedFolders?: ReadonlySet<string> },
): Array<GitChangeDisplayRow<TChange>> {
  if (options.mode === "list") {
    return changes.map((change) => ({ kind: "file", change, depth: 0 }));
  }
  const collapsed = options.collapsedFolders ?? new Set<string>();
  const byFolder = new Map<string, TChange[]>();
  const rootFiles: TChange[] = [];
  for (const change of changes) {
    const folder = gitChangeFolderOf(change.workspaceRelativePath);
    if (!folder) {
      rootFiles.push(change);
      continue;
    }
    const bucket = byFolder.get(folder);
    if (bucket) bucket.push(change);
    else byFolder.set(folder, [change]);
  }
  const folders = [...byFolder.keys()].sort((a, b) => a.localeCompare(b));
  const rows: Array<GitChangeDisplayRow<TChange>> = [];
  for (const folder of folders) {
    // Hidden when any ancestor folder is collapsed.
    const ancestors = folder.split("/").map((_, index, parts) => parts.slice(0, index + 1).join("/"));
    if (ancestors.slice(0, -1).some((ancestor) => collapsed.has(ancestor))) continue;
    const subtree = folders.filter((other) => isUnderFolder(other, folder));
    let fileCount = 0;
    let added = 0;
    let removed = 0;
    for (const sub of subtree) {
      for (const change of byFolder.get(sub)!) {
        fileCount += 1;
        added += change.added;
        removed += change.removed;
      }
    }
    const isCollapsed = collapsed.has(folder);
    rows.push({
      kind: "folder",
      folderPath: folder,
      name: folder.split("/").at(-1) ?? folder,
      depth: folderDepth(folder),
      fileCount,
      added,
      removed,
      collapsed: isCollapsed,
    });
    if (!isCollapsed) {
      for (const change of byFolder.get(folder)!) {
        rows.push({ kind: "file", change, depth: folderDepth(folder) + 1 });
      }
    }
  }
  for (const change of rootFiles) {
    rows.push({ kind: "file", change, depth: 0 });
  }
  return rows;
}
