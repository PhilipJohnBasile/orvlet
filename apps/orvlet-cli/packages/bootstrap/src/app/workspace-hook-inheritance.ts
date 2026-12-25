import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { resolveWorkspaceHookTrustIdentity } from "@orvlet/shared/managed-worktree";

export async function resolveHookInheritance(
  workingDirectory: string,
  workspaceIdentity: string,
  dataBaseDir = process.env.ORVLET_DATA_BASE_DIR?.trim() || homedir(),
) {
  // Only an actual local path can enter Git discovery. Keep remote and custom owners separate.
  const workspacePath = resolve(workingDirectory);
  if (workspaceIdentity !== workspacePath) return undefined;
  const lookup = () => resolveWorkspaceHookTrustIdentity({ workspacePath, workspaceIdentity, dataBaseDir });
  const sourceIdentity = await lookup();
  if (sourceIdentity === workspaceIdentity) return undefined;
  const checkout = await realpath(workspacePath).catch(() => undefined);
  if (!checkout) return undefined;
  return {
    workspaceIdentity,
    sourceIdentity,
    async matches(cwd: string): Promise<boolean> {
      return await realpath(cwd) === checkout && await realpath(workspacePath) === checkout
        && await lookup() === sourceIdentity;
    },
  };
}
