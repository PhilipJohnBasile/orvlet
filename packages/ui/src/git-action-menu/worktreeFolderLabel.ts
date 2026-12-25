// Row 2562 (specs/worktrees.md): the folder name shown under a worktree's branch name, only when it adds information.

/** Last segment of a path or branch name (`feature/login` → `login`). */
function leaf(value: string): string {
  return value.split(/[\\/]/u).filter(Boolean).pop() ?? value;
}

/**
 * The worktree's folder name when it differs from its branch's last segment, else null.
 * A detached worktree has no branch, so its folder name is always worth showing.
 */
export function worktreeFolderLabel(entry: { path: string; branch: string | null }): string | null {
  const folder = leaf(entry.path);
  if (!folder) return null;
  if (entry.branch && leaf(entry.branch) === folder) return null;
  return folder;
}
