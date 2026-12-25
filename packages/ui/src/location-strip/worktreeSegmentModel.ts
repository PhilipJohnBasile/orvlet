// Row 2488 (specs/location-strip.md "Worktree list"): what the always-visible worktree segment shows. Pure.
import type { GitWorktreeEntry } from "@orvlet/shared";
import { worktreeFolderLabel } from "@/git-action-menu/worktreeFolderLabel.js";

export interface WorktreeSegmentView {
  /** The current worktree: its branch, or its folder when detached. */
  current: string;
  /** The current worktree's checkout folder (specs/worktrees.md: the real path is the tooltip). */
  currentPath: string;
  /** "3 worktrees", or null when this is the only one. */
  count: string | null;
  rows: Array<{ path: string; label: string; folder: string | null; isCurrent: boolean; canOpen: boolean }>;
}

/** Listed worktrees of the repository; a bare checkout holds no files and is left out. */
export function buildWorktreeSegment(entries: readonly GitWorktreeEntry[]): WorktreeSegmentView | null {
  const shown = entries.filter((entry) => !entry.isBare);
  if (shown.length === 0) return null;
  const current = shown.find((entry) => entry.isCurrent) ?? shown[0]!;
  const label = (entry: GitWorktreeEntry) => entry.branch ?? worktreeFolderLabel(entry) ?? "(detached)";
  return {
    current: label(current),
    currentPath: current.path,
    count: shown.length > 1 ? `${shown.length} worktrees` : null,
    rows: shown.map((entry) => ({
      path: entry.path,
      label: label(entry),
      folder: entry.branch ? worktreeFolderLabel(entry) : null,
      isCurrent: entry.isCurrent,
      canOpen: !entry.isCurrent && !entry.prunable,
    })),
  };
}
