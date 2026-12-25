import type { WorkspacePurpose } from "@orvlet/shared";
import { getPathLeaf } from "@/lib/path.js";

/**
 * Which workspace's .orvletignore the Workspace file search page edits. The default conversation
 * workspace ("No project") is not a project, so the editor is unavailable there.
 */
export type WorkspaceFileSearchTarget =
  | { kind: "none" }
  | { kind: "project"; name: string; path: string; isRemote: boolean };

export function resolveWorkspaceFileSearchTarget({
  workspacePath,
  workspaceIdentity,
  workspacePurpose,
  workspaceLabel,
}: {
  workspacePath?: string | null;
  workspaceIdentity?: string;
  workspacePurpose?: WorkspacePurpose;
  workspaceLabel?: string;
}): WorkspaceFileSearchTarget {
  const path = workspacePath?.trim();
  if (!path || workspacePurpose === "conversation") {
    return { kind: "none" };
  }
  const name = workspaceLabel?.trim() || getPathLeaf(path).trim() || path;
  return { kind: "project", name, path, isRemote: Boolean(workspaceIdentity?.trim()) };
}
