/* eslint-disable max-lines -- the file-tree model concentrates the construction of maintenance routes, ordering, and image/media previews. */
import type { FileEntry, GitFileChange, GitRepositorySummary } from "@orvlet/shared";
import { getPathLeaf } from "@/lib/path.js";
import { inferImageMediaType, inferMediaPreview, type CodeViewerSource } from "@/lib/codeViewer.js";

export interface WorkspaceFileTreeNode {
  path: string;
  name: string;
  type: FileEntry["type"];
  depth: number;
  isSymbolicLink?: boolean;
}

export interface WorkspaceFileTreeRow extends WorkspaceFileTreeNode {
  expanded: boolean;
  loaded: boolean;
  loading: boolean;
  error: Error | null;
  compactedPaths?: string[];
}

export type WorkspaceFileGitStatus =
  | "modified"
  | "added"
  | "deleted"
  | "renamed"
  | "untracked"
  | "ignored";

const WORKSPACE_FILE_GIT_STATUS_PRIORITY: Record<WorkspaceFileGitStatus, number> = {
  ignored: 0,
  modified: 1,
  renamed: 2,
  deleted: 3,
  added: 4,
  untracked: 5,
};

const WORKSPACE_FILE_GIT_DIRECTORY_STATUS_PRIORITY: Record<WorkspaceFileGitStatus, number> = {
  added: 1,
  deleted: 1,
  renamed: 1,
  untracked: 1,
  modified: 2,
  ignored: 3,
};

function normalizeForRelativePath(path: string): string {
  return path.replace(/\\/g, "/").replace(/\/+$/, "");
}

function normalizeForGitStatusPath(path: string): string {
  return normalizeForRelativePath(path);
}

function resolveWorkspaceFileGitStatus(
  change: Pick<GitFileChange, "isUntracked" | "kind" | "section">,
): WorkspaceFileGitStatus {
  if (change.isUntracked || change.section === "untracked") {
    return "untracked";
  }

  return change.kind;
}

export function buildWorkspaceFileGitStatusByPath(
  changes: readonly Pick<GitFileChange, "path" | "isUntracked" | "kind" | "section">[],
): Map<string, WorkspaceFileGitStatus> {
  const statusByPath = new Map<string, WorkspaceFileGitStatus>();

  for (const change of changes) {
    const pathKey = normalizeForGitStatusPath(change.path);
    const nextStatus = resolveWorkspaceFileGitStatus(change);
    const existingStatus = statusByPath.get(pathKey);
    // Fix: previously the file tree merged M/U for Git changes, which breaks staged added/deleted/renamed
    // The real state would be lost in the tree; here the status priority is kept, to handle a file that exists as both staged and unstaged records.
    if (
      existingStatus &&
      WORKSPACE_FILE_GIT_STATUS_PRIORITY[existingStatus] >=
        WORKSPACE_FILE_GIT_STATUS_PRIORITY[nextStatus]
    ) {
      continue;
    }

    statusByPath.set(pathKey, nextStatus);
  }

  return statusByPath;
}

/** Added/removed line counts for one changed file (row 2215, shown in Changed mode). */
export interface WorkspaceFileLineCounts {
  added: number;
  removed: number;
}

/** Per-path line counts summed over the staged and unstaged records of the same file. */
export function buildWorkspaceFileLineCountsByPath(
  changes: readonly Pick<GitFileChange, "path" | "added" | "removed">[],
): Map<string, WorkspaceFileLineCounts> {
  const countsByPath = new Map<string, WorkspaceFileLineCounts>();
  for (const change of changes) {
    const pathKey = normalizeForGitStatusPath(change.path);
    const existing = countsByPath.get(pathKey);
    countsByPath.set(pathKey, {
      added: (existing?.added ?? 0) + change.added,
      removed: (existing?.removed ?? 0) + change.removed,
    });
  }
  return countsByPath;
}

export function getWorkspaceFileLineCounts(
  countsByPath: ReadonlyMap<string, WorkspaceFileLineCounts>,
  filePath: string,
): WorkspaceFileLineCounts | null {
  return countsByPath.get(normalizeForGitStatusPath(filePath)) ?? null;
}

export function isWorkspaceFileTreeGitStatusAvailable(
  summary: Pick<GitRepositorySummary, "isGitAvailable" | "isRepository">,
): boolean {
  // Fix: `getChanges()` in the Git workspace can also return an empty set, which must not be read as "success".
  // When it becomes a Git file tree, only show the changes filter when Git is available and the current workspace belongs to the repository.
  return summary.isGitAvailable && summary.isRepository;
}

export function getWorkspaceFileGitStatus(
  statusByPath: ReadonlyMap<string, WorkspaceFileGitStatus>,
  filePath: string,
): WorkspaceFileGitStatus | null {
  return statusByPath.get(normalizeForGitStatusPath(filePath)) ?? null;
}

export function buildWorkspaceFileIgnoredPathSet(paths: readonly string[]): Set<string> {
  return new Set(paths.map((path) => normalizeForGitStatusPath(path)));
}

export function isWorkspaceFileGitIgnored(
  ignoredPathSet: ReadonlySet<string>,
  filePath: string,
): boolean {
  return ignoredPathSet.has(normalizeForGitStatusPath(filePath));
}

/**
 * specs/t3-community-requests.md "Show ignored files": the default tree honors .gitignore and hides
 * Git's internal `.git` metadata directory. This removes ignored children (and, by consequence,
 * their subtrees) from the loaded directories. Git status data is untouched; the ignored set only
 * decides which rows are drawn.
 */
export function withoutIgnoredWorkspaceFileTreeNodes(
  childrenByDirectory: ReadonlyMap<string, readonly WorkspaceFileTreeNode[]>,
  ignoredPathSet: ReadonlySet<string>,
): Map<string, WorkspaceFileTreeNode[]> {
  const next = new Map<string, WorkspaceFileTreeNode[]>();
  for (const [directory, children] of childrenByDirectory) {
    next.set(
      directory,
      [...children].filter(
        (child) =>
          !(child.type === "directory" && child.name === ".git") &&
          !isWorkspaceFileGitIgnored(ignoredPathSet, child.path),
      ),
    );
  }
  return next;
}

export function isWorkspaceFileTreeDeletedFile(
  row: Pick<WorkspaceFileTreeRow, "type">,
  gitStatus: WorkspaceFileGitStatus | null | undefined,
): boolean {
  return row.type !== "directory" && gitStatus === "deleted";
}

export function isWorkspaceFileTreeAutoFlattenableDirectory(
  node: Pick<WorkspaceFileTreeNode, "type" | "isSymbolicLink"> | undefined,
): node is WorkspaceFileTreeNode {
  // Symlinked directories can be shown and opened manually, but must not take part in the automatic empty-directory chain;
  // A self/parent symlink would break the trail string, continuously loading linked-dir/linked-dir/....
  return node?.type === "directory" && node.isSymbolicLink !== true;
}

export function getWorkspaceDirectoryGitStatuses(
  statusByPath: ReadonlyMap<string, WorkspaceFileGitStatus>,
  directoryPath: string,
): WorkspaceFileGitStatus[] {
  const normalizedDirectoryPath = normalizeForGitStatusPath(directoryPath);
  const directoryPrefix = `${normalizedDirectoryPath}/`;
  const statuses = new Set<WorkspaceFileGitStatus>();

  for (const [path, status] of statusByPath) {
    if (!normalizeForGitStatusPath(path).startsWith(directoryPrefix)) {
      continue;
    }

    statuses.add(status);
  }

  return [...statuses].sort(
    (left, right) =>
      // Repaired by: Catalogue descendant previously followed the file status integration priority, resulting in U/A/D will be covered M.
      // VS Code of Git resource priority is modified Higher than new/delete/The name/not being traced,
      // The directory aggregate only determines the style of the folder, so use this set separately decoration the priority.
      WORKSPACE_FILE_GIT_DIRECTORY_STATUS_PRIORITY[right] -
      WORKSPACE_FILE_GIT_DIRECTORY_STATUS_PRIORITY[left],
  );
}

export function addDeletedGitStatusRowsToWorkspaceFileTree(params: {
  rootPath: string;
  childrenByDirectory: Map<string, WorkspaceFileTreeNode[]>;
  statusByPath: ReadonlyMap<string, WorkspaceFileGitStatus>;
}): Map<string, WorkspaceFileTreeNode[]> {
  let nextChildrenByDirectory: Map<string, WorkspaceFileTreeNode[]> | null = null;

  for (const [path, status] of params.statusByPath) {
    if (status !== "deleted") {
      continue;
    }

    const parentDirectory = getWorkspaceFileParentDirectory(params.rootPath, path);
    if (!parentDirectory) {
      continue;
    }

    const currentChildren =
      (nextChildrenByDirectory ?? params.childrenByDirectory).get(parentDirectory) ?? null;
    if (!currentChildren) {
      continue;
    }

    if (currentChildren.some((child) => areWorkspaceFilePathsEqual(child.path, path))) {
      continue;
    }

    const nextChildren = [
      ...currentChildren,
      {
        path,
        name: getPathLeaf(path),
        type: "file" as const,
        depth: getWorkspaceFileDirectoryChildDepth(params.rootPath, parentDirectory),
      },
    ].sort((left, right) => {
      if (left.type !== right.type) {
        return left.type === "directory" ? -1 : 1;
      }

      return left.name.localeCompare(right.name);
    });

    // The repair: deleted The file is no longer in the file system, alone readdir cannot be produced,
    // The result is that the file tree can only display the accumulation points on the directory, not see the specific file D The state.
    nextChildrenByDirectory ??= new Map(params.childrenByDirectory);
    nextChildrenByDirectory.set(parentDirectory, nextChildren);
  }

  return nextChildrenByDirectory ?? params.childrenByDirectory;
}

export function getWorkspaceFileRelativePath(workspacePath: string, filePath: string): string {
  const normalizedWorkspacePath = normalizeForRelativePath(workspacePath);
  const normalizedFilePath = normalizeForRelativePath(filePath);

  if (normalizedWorkspacePath === normalizedFilePath) {
    return ".";
  }

  const workspacePrefix = `${normalizedWorkspacePath}/`;
  if (normalizedFilePath.startsWith(workspacePrefix)) {
    return normalizedFilePath.slice(workspacePrefix.length);
  }

  return getPathLeaf(filePath);
}

export function areWorkspaceFilePathsEqual(leftPath: string, rightPath: string): boolean {
  return normalizeForRelativePath(leftPath) === normalizeForRelativePath(rightPath);
}

export function isWorkspaceFilePathInside(workspacePath: string, filePath: string): boolean {
  const normalizedWorkspacePath = normalizeForRelativePath(workspacePath);
  const normalizedFilePath = normalizeForRelativePath(filePath);
  return (
    normalizedFilePath === normalizedWorkspacePath ||
    normalizedFilePath.startsWith(`${normalizedWorkspacePath}/`)
  );
}

export function getWorkspaceFileAncestorDirectories(
  workspacePath: string,
  filePath: string,
): string[] {
  const normalizedWorkspacePath = normalizeForRelativePath(workspacePath);
  const normalizedFilePath = normalizeForRelativePath(filePath);
  const workspacePrefix = `${normalizedWorkspacePath}/`;

  if (
    !isWorkspaceFilePathInside(workspacePath, filePath) ||
    normalizedFilePath === normalizedWorkspacePath
  ) {
    return [];
  }

  const relativePath = normalizedFilePath.slice(workspacePrefix.length);
  const relativeSegments = relativePath.split("/").filter(Boolean);
  if (relativeSegments.length <= 1) {
    return [];
  }

  const separator = filePath.includes("\\") && !filePath.includes("/") ? "\\" : "/";
  const basePath = workspacePath.replace(/[\\/]+$/, "");
  const ancestorSegments = relativeSegments.slice(0, -1);
  const ancestors: string[] = [];
  let currentPath = basePath;

  for (const segment of ancestorSegments) {
    currentPath = `${currentPath}${separator}${segment}`;
    ancestors.push(currentPath);
  }

  return ancestors;
}

export function getWorkspaceFileDirectoryChildDepth(
  workspacePath: string,
  directoryPath: string,
): number {
  const normalizedWorkspacePath = normalizeForRelativePath(workspacePath);
  const normalizedDirectoryPath = normalizeForRelativePath(directoryPath);

  if (
    normalizedDirectoryPath === normalizedWorkspacePath ||
    !isWorkspaceFilePathInside(workspacePath, directoryPath)
  ) {
    return 0;
  }

  const workspacePrefix = `${normalizedWorkspacePath}/`;
  return normalizedDirectoryPath.slice(workspacePrefix.length).split("/").filter(Boolean).length;
}

export function getWorkspaceFileParentDirectory(
  workspacePath: string,
  directoryPath: string,
): string | null {
  const normalizedWorkspacePath = normalizeForRelativePath(workspacePath);
  const normalizedDirectoryPath = normalizeForRelativePath(directoryPath);

  if (
    normalizedDirectoryPath === normalizedWorkspacePath ||
    !isWorkspaceFilePathInside(workspacePath, directoryPath)
  ) {
    return null;
  }

  const workspacePrefix = `${normalizedWorkspacePath}/`;
  const relativeSegments = normalizedDirectoryPath
    .slice(workspacePrefix.length)
    .split("/")
    .filter(Boolean);
  const parentSegments = relativeSegments.slice(0, -1);
  if (parentSegments.length === 0) {
    return workspacePath.replace(/[\\/]+$/, "");
  }

  const separator = directoryPath.includes("\\") && !directoryPath.includes("/") ? "\\" : "/";
  return `${workspacePath.replace(/[\\/]+$/, "")}${separator}${parentSegments.join(separator)}`;
}

function normalizeWorkspaceFileTreeSearchQuery(query: string): string {
  return query.trim().toLocaleLowerCase();
}

function isWorkspaceFileTreeRowChanged(
  row: WorkspaceFileTreeRow,
  statusByPath: ReadonlyMap<string, WorkspaceFileGitStatus>,
): boolean {
  const gitStatus = getWorkspaceFileGitStatus(statusByPath, row.path);
  if (gitStatus && gitStatus !== "ignored") {
    return true;
  }

  return (
    row.type === "directory" && getWorkspaceDirectoryGitStatuses(statusByPath, row.path).length > 0
  );
}

export function filterWorkspaceFileTreeRows(params: {
  rows: WorkspaceFileTreeRow[];
  searchQuery: string;
  changedOnly: boolean;
  statusByPath: ReadonlyMap<string, WorkspaceFileGitStatus>;
}): WorkspaceFileTreeRow[] {
  const changedFilteredRows = params.changedOnly
    ? params.rows.filter((row) => isWorkspaceFileTreeRowChanged(row, params.statusByPath))
    : params.rows;
  const normalizedSearchQuery = normalizeWorkspaceFileTreeSearchQuery(params.searchQuery);

  if (!normalizedSearchQuery) {
    return changedFilteredRows;
  }

  const matchedRows = changedFilteredRows.filter((row) =>
    row.name.toLocaleLowerCase().includes(normalizedSearchQuery),
  );
  if (matchedRows.length === 0) {
    return [];
  }

  const matchedPathSet = new Set(matchedRows.map((row) => row.path));
  const matchedDirectoryPaths = matchedRows
    .filter((row) => row.type === "directory")
    .map((row) => row.path);

  return changedFilteredRows.filter((row) => {
    if (matchedPathSet.has(row.path)) {
      return true;
    }

    if (
      row.type === "directory" &&
      matchedRows.some((matchedRow) => isWorkspaceFilePathInside(row.path, matchedRow.path))
    ) {
      return true;
    }

    return matchedDirectoryPaths.some((directoryPath) =>
      isWorkspaceFilePathInside(directoryPath, row.path),
    );
  });
}

export function flattenWorkspaceFileTreeRows(params: {
  rootPath: string;
  childrenByDirectory: Map<string, WorkspaceFileTreeNode[]>;
  expandedPaths: Set<string>;
  loadedDirectoryPaths: Set<string>;
  loadingDirectoryPaths: Set<string>;
  errorByDirectory: Map<string, Error>;
  flattenEmptyDirectories?: boolean;
}): WorkspaceFileTreeRow[] {
  const rows: WorkspaceFileTreeRow[] = [];

  function compactDirectoryNode(node: WorkspaceFileTreeNode): {
    node: WorkspaceFileTreeNode;
    compactedPaths?: string[];
    childDepthOffset: number;
  } {
    if (!params.flattenEmptyDirectories || !isWorkspaceFileTreeAutoFlattenableDirectory(node)) {
      return { node, childDepthOffset: 0 };
    }

    const compactedNodes = [node];
    let currentNode = node;

    while (
      params.loadedDirectoryPaths.has(currentNode.path) &&
      !params.loadingDirectoryPaths.has(currentNode.path) &&
      !params.errorByDirectory.has(currentNode.path)
    ) {
      const children = params.childrenByDirectory.get(currentNode.path) ?? [];
      if (children.length !== 1 || !isWorkspaceFileTreeAutoFlattenableDirectory(children[0])) {
        break;
      }

      currentNode = children[0];
      compactedNodes.push(currentNode);
    }

    if (compactedNodes.length === 1) {
      return { node, childDepthOffset: 0 };
    }

    return {
      node: {
        ...currentNode,
        depth: node.depth,
        name: compactedNodes.map((compactedNode) => compactedNode.name).join("/"),
      },
      compactedPaths: compactedNodes.map((compactedNode) => compactedNode.path),
      childDepthOffset: currentNode.depth - node.depth,
    };
  }

  function visit(directoryPath: string, depthOffset = 0) {
    const children = params.childrenByDirectory.get(directoryPath) ?? [];
    for (const child of children) {
      const compacted = compactDirectoryNode({
        ...child,
        depth: child.depth - depthOffset,
      });
      const representedPaths = compacted.compactedPaths ?? [compacted.node.path];
      const expanded = representedPaths.some((path) => params.expandedPaths.has(path));
      rows.push({
        ...compacted.node,
        expanded,
        loaded: params.loadedDirectoryPaths.has(compacted.node.path),
        loading: params.loadingDirectoryPaths.has(compacted.node.path),
        error: params.errorByDirectory.get(compacted.node.path) ?? null,
        ...(compacted.compactedPaths ? { compactedPaths: compacted.compactedPaths } : {}),
      });

      if (compacted.node.type === "directory" && expanded) {
        visit(compacted.node.path, depthOffset + compacted.childDepthOffset);
      }
    }
  }

  visit(params.rootPath);
  return rows;
}

export function createCodeViewerSourceForWorkspaceFile(path: string): CodeViewerSource {
  const title = getPathLeaf(path);
  const mediaType = inferImageMediaType(path);
  if (mediaType && mediaType !== "image/svg+xml") {
    return {
      type: "image",
      title,
      path,
      mediaType,
    };
  }

  const mediaPreview = inferMediaPreview(path);
  if (mediaPreview) {
    return {
      type: "media",
      title,
      path,
      ...mediaPreview,
    };
  }

  return {
    type: "file",
    title,
    path,
  };
}
