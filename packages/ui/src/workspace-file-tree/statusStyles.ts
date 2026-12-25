import type { WorkspaceFileGitStatus } from "@/workspace-file-tree/model.js";

export function getWorkspaceFileGitStatusIndicator(status: WorkspaceFileGitStatus): string | null {
  switch (status) {
    case "modified":
      return "M";
    case "added":
      return "A";
    case "deleted":
      return "D";
    case "renamed":
      return "R";
    case "untracked":
      return "U";
    case "ignored":
      // Shown only when ignored files are revealed; the spec gives them the Ignored label
      // (specs/t3-community-requests.md).
      return "I";
  }
}

export function getWorkspaceFileGitStatusTextClassName(
  status?: WorkspaceFileGitStatus,
): string | null {
  switch (status) {
    case "added":
      return "text-git-added";
    case "untracked":
      return "text-git-untracked";
    case "deleted":
      return "text-git-deleted";
    case "ignored":
      return "text-git-ignored";
    case "renamed":
      return "text-git-renamed";
    case "modified":
      return "text-git-modified";
    default:
      return null;
  }
}

export function getWorkspaceFileTreeRowDisplayGitStatus({
  gitStatus,
  directoryGitStatuses,
}: {
  gitStatus: WorkspaceFileGitStatus | null;
  directoryGitStatuses: WorkspaceFileGitStatus[];
}): WorkspaceFileGitStatus | undefined {
  // Correction: Hard coding priority before the text color of the directory untracked, and descendant the round point
  // The aggregate status priority is incoherent, leading to conflict between the same directory text and the color of the round point.
  return gitStatus ?? directoryGitStatuses[0];
}

export function getWorkspaceFileGitStatusIndicatorClassName(
  status: WorkspaceFileGitStatus,
): string | null {
  switch (status) {
    case "added":
      return "text-git-added";
    case "untracked":
      return "text-git-untracked";
    case "deleted":
      return "text-git-deleted";
    case "renamed":
      return "text-git-renamed";
    case "modified":
      return "text-git-modified";
    case "ignored":
      return "text-git-ignored";
  }
}

export function getWorkspaceFileGitStatusDotClassName(status?: WorkspaceFileGitStatus): string {
  switch (status) {
    case "added":
      return "bg-git-added";
    case "untracked":
      return "bg-git-untracked";
    case "deleted":
      return "bg-git-deleted";
    case "ignored":
      return "bg-git-ignored";
    case "renamed":
      return "bg-git-renamed";
    case "modified":
      return "bg-git-modified";
    default:
      return "bg-git-descendant";
  }
}
