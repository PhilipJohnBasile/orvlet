import { GitLabMergeRequestBadge } from "@/gitlab/GitLabMergeRequestBadge.js";

/**
 * Hover and focus hide a task row's metadata line, which holds the explicit GitLab MR check
 * (specs/gitlab-merge-requests.md). While that line is hidden, the same badge is mounted with the
 * row actions so the check stays reachable by mouse and keyboard.
 */
export function TaskRowForgeStatusAction({
  metadataHidden,
  hasPendingInteraction,
  isArchiveConfirming,
  workspacePath,
  workspaceIdentity,
  remoteSessionId,
}: {
  metadataHidden: boolean;
  hasPendingInteraction: boolean;
  isArchiveConfirming: boolean;
  workspacePath: string;
  workspaceIdentity?: string | null;
  remoteSessionId?: string;
}) {
  if (!metadataHidden || hasPendingInteraction || isArchiveConfirming) return null;
  return (
    <span className="inline-flex shrink-0 items-center px-0.5 text-foreground-subtle" data-task-row-forge-status="">
      <GitLabMergeRequestBadge
        workspacePath={workspacePath}
        workspaceIdentity={workspaceIdentity}
        {...(remoteSessionId ? { remoteSessionId } : {})}
        compact
      />
    </span>
  );
}
