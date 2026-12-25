// Expanded folders and scroll position of the Files panel, remembered per workspace
// (specs/editor-workspace.md, ledger row 2215). Only UI state is stored: paths the user expanded and
// the vertical scroll offset, capped and validated so a stale or hand-edited entry cannot expand a
// folder outside the workspace or restore an absurd offset.
import { isWorkspaceFilePathInside } from "@/workspace-file-tree/model.js";

export interface WorkspaceFileTreeViewState {
  expandedPaths: string[];
  scrollTop: number;
}

export const WORKSPACE_FILE_TREE_VIEW_STORAGE_PREFIX = "orvlet-file-tree-view:v1:";
const MAX_EXPANDED_PATHS = 500;
const MAX_SCROLL_TOP = 10_000_000;

/** The identity rule of the workspace (AGENTS.md): the trimmed remote identity, else the path. */
export function workspaceFileTreeViewKey(workspacePath: string, workspaceIdentity?: string): string {
  return workspaceIdentity?.trim() || workspacePath;
}

export function workspaceFileTreeViewStorageKey(workspaceKey: string): string {
  return `${WORKSPACE_FILE_TREE_VIEW_STORAGE_PREFIX}${workspaceKey}`;
}

export function emptyWorkspaceFileTreeViewState(): WorkspaceFileTreeViewState {
  return { expandedPaths: [], scrollTop: 0 };
}

export function parseWorkspaceFileTreeViewState(
  value: unknown,
  workspacePath: string,
): WorkspaceFileTreeViewState {
  if (!value || typeof value !== "object") return emptyWorkspaceFileTreeViewState();
  const record = value as { expandedPaths?: unknown; scrollTop?: unknown };
  const expandedPaths: string[] = [];
  const seen = new Set<string>();
  if (Array.isArray(record.expandedPaths)) {
    for (const candidate of record.expandedPaths) {
      if (typeof candidate !== "string" || !candidate) continue;
      if (!isWorkspaceFilePathInside(workspacePath, candidate)) continue;
      const key = candidate.replace(/\\/gu, "/").replace(/\/+$/u, "");
      if (seen.has(key)) continue;
      seen.add(key);
      expandedPaths.push(candidate);
      if (expandedPaths.length >= MAX_EXPANDED_PATHS) break;
    }
  }
  const scrollTop =
    typeof record.scrollTop === "number" && Number.isFinite(record.scrollTop)
      ? Math.min(Math.max(0, Math.round(record.scrollTop)), MAX_SCROLL_TOP)
      : 0;
  return { expandedPaths, scrollTop };
}

export function readWorkspaceFileTreeViewState(
  storage: Pick<Storage, "getItem"> | null | undefined,
  workspacePath: string,
  workspaceIdentity?: string,
): WorkspaceFileTreeViewState {
  if (!storage) return emptyWorkspaceFileTreeViewState();
  try {
    const raw = storage.getItem(workspaceFileTreeViewStorageKey(workspaceFileTreeViewKey(workspacePath, workspaceIdentity)));
    return raw ? parseWorkspaceFileTreeViewState(JSON.parse(raw), workspacePath) : emptyWorkspaceFileTreeViewState();
  } catch {
    return emptyWorkspaceFileTreeViewState();
  }
}

export function writeWorkspaceFileTreeViewState(
  storage: Pick<Storage, "setItem"> | null | undefined,
  workspacePath: string,
  workspaceIdentity: string | undefined,
  state: WorkspaceFileTreeViewState,
): void {
  if (!storage) return;
  try {
    const bounded = parseWorkspaceFileTreeViewState(state, workspacePath);
    storage.setItem(
      workspaceFileTreeViewStorageKey(workspaceFileTreeViewKey(workspacePath, workspaceIdentity)),
      JSON.stringify(bounded),
    );
  } catch {
    // Storage unavailable (private mode, quota): the panel still works, only recall is lost.
  }
}
