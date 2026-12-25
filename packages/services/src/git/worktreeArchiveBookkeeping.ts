// Archived worktree cleanup (specs/worktrees.md): what the Local Host does when a user archives or
// unarchives a task. Archive records the time on the task's worktree; unarchive clears it and, when
// the cleanup already parked that worktree, restores it from its snapshot.
import type { GitWorktreeService } from "./worktreeService.js";

export async function recordTaskArchivedChange(
  worktrees: Pick<GitWorktreeService, "noteUse" | "findParked" | "restoreParked">,
  target: { workspacePath: string; workspaceIdentity?: string },
  archived: boolean,
): Promise<{ restored: boolean }> {
  if (target.workspaceIdentity?.trim()) return { restored: false };
  await worktrees.noteUse({ workspacePath: target.workspacePath, event: archived ? "archived" : "unarchived" });
  if (archived) return { restored: false };
  const parked = await worktrees.findParked({ workspacePath: target.workspacePath });
  if (!parked) return { restored: false };
  await worktrees.restoreParked({ workspacePath: parked.parentWorkspacePath, recoveryId: parked.recoveryId, confirm: true });
  return { restored: true };
}
