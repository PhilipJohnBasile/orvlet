/**
 * The per-connection Worktree folder of an SSH target (specs/ssh-remote-workspaces.md, "Worktree
 * folder per connection"). Pure and browser-safe; the remote Host applies it when it creates a worktree.
 */
export const SSH_WORKTREE_FOLDER_MAX_CHARS = 1024;

function segmentsOf(path: string): string[] | null {
  const segments: string[] = [];
  for (const part of path.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (segments.length === 0) return null;
      segments.pop();
    } else segments.push(part);
  }
  return segments;
}

/** A clean absolute POSIX path on the remote host, or undefined when the text is not usable. */
export function normalizeSshWorktreeFolder(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.trim();
  if (!text || text.length > SSH_WORKTREE_FOLDER_MAX_CHARS || text.includes("\0") || !text.startsWith("/")) {
    return undefined;
  }
  const segments = segmentsOf(text);
  return segments && segments.length > 0 ? `/${segments.join("/")}` : undefined;
}

function startsWithSegments(path: string[], prefix: string[]): boolean {
  return prefix.length <= path.length && prefix.every((part, index) => path[index] === part);
}

/**
 * The connection folder when it may be used for this project, else null (the Host then falls back to
 * its own Worktrees setting and managed default). A folder inside the project, or one that contains
 * it, is ignored.
 */
export function resolveConnectionWorktreeFolder(connectionFolder: unknown, projectPath: string): string | null {
  const folder = normalizeSshWorktreeFolder(connectionFolder);
  if (!folder) return null;
  const project = segmentsOf(projectPath.trim().startsWith("/") ? projectPath.trim() : `/${projectPath.trim()}`) ?? [];
  const candidate = segmentsOf(folder) ?? [];
  if (startsWithSegments(candidate, project) || startsWithSegments(project, candidate)) return null;
  return folder;
}
