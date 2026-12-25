import type { IGitService } from "@orvlet/services";
import {
  buildWorkspaceFileGitStatusByPath,
  buildWorkspaceFileLineCountsByPath,
  isWorkspaceFileTreeGitStatusAvailable,
  type WorkspaceFileGitStatus,
  type WorkspaceFileLineCounts,
} from "@/workspace-file-tree/model.js";

interface WorkspaceFileTreeGitStatusState {
  available: boolean;
  statusByPath: Map<string, WorkspaceFileGitStatus>;
  lineCountsByPath: Map<string, WorkspaceFileLineCounts>;
}

/** A change path as the file tree names the same file: under the workspace path the user opened. */
export function workspaceFileTreeChangePath(workspacePath: string, change: { path: string; workspaceRelativePath?: string }): string {
  const relative = change.workspaceRelativePath?.replace(/\\/gu, "/").replace(/^\.\/+/u, "");
  if (!relative || relative === ".") return change.path;
  // Git resolves the repository root physically (for example /private/var for a /var path), so an
  // absolute change path can differ from the path the tree lists; the workspace-relative path does
  // not (row 2215: Changed listed nothing when the workspace path was not the physical path).
  return `${workspacePath.replace(/\\/gu, "/").replace(/\/+$/u, "")}/${relative}`;
}

export async function loadWorkspaceFileTreeGitStatus(params: {
  gitService: IGitService;
  workspacePath: string;
}): Promise<WorkspaceFileTreeGitStatusState> {
  const gitRefresh = await params.gitService.refresh({
    workspacePath: params.workspacePath,
  });
  const available = isWorkspaceFileTreeGitStatusAvailable(gitRefresh.summary);

  const changes = [...gitRefresh.unstagedChanges, ...gitRefresh.stagedChanges].map((change) => ({
    ...change,
    path: workspaceFileTreeChangePath(params.workspacePath, change),
  }));
  return {
    available,
    statusByPath: available ? buildWorkspaceFileGitStatusByPath(changes) : new Map(),
    lineCountsByPath: available ? buildWorkspaceFileLineCountsByPath(changes) : new Map(),
  };
}
