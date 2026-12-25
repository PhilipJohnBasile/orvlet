// Starting a task from a Linear issue (specs/linear-issue-tasks.md "Issue to task"): the issue is
// read again by its source and must match the reviewed digest, then the workspace's owning Host
// creates the worktree, the Local Host records the task link and the existing task-start path opens it.
import type { IGitService, ILinearService } from "@orvlet/services";
import { buildRemoteWorkspaceIdentity, type RemoteTarget } from "@orvlet/shared";
import type { LinearIssuePreview, LinearTaskSource } from "@orvlet/shared/linear-issues";
import { resolveIssueTaskRemoteRoute, type IssueTaskReady } from "./issueTask.js";

/** Where the dialog reads Linear: the Local Host's key, or the workspace Host's Linear MCP server. */
export interface LinearIssueSourcePort {
  readonly source: LinearTaskSource;
  /** Reads the issue again and refuses a changed one; returns the task prompt. */
  prepare(reviewed: LinearIssuePreview, instruction: string): Promise<{ issue: LinearIssuePreview; prompt: string }>;
}

export interface LinearIssueTaskSelection {
  workspacePath: string;
  workspaceIdentity?: string;
  reviewed: LinearIssuePreview;
  branchSlug: string;
  baseRef: string;
  instruction: string;
  isRemoteTarget: boolean;
  remoteSessionId?: string;
  remoteTarget?: RemoteTarget;
}

export async function prepareLinearIssueTaskInDialog(
  deps: {
    source: LinearIssueSourcePort;
    git: Pick<IGitService, "createWorktree">;
    links?: Pick<ILinearService, "recordTaskLink">;
  },
  selection: LinearIssueTaskSelection,
  isCurrent: () => boolean = () => true,
): Promise<IssueTaskReady> {
  const { workspaceIdentity, remoteRoute } = resolveIssueTaskRemoteRoute({
    workspacePath: selection.workspacePath,
    ...(selection.workspaceIdentity ? { workspaceIdentity: selection.workspaceIdentity } : {}),
    isRemoteTarget: selection.isRemoteTarget,
    ...(selection.remoteSessionId ? { remoteSessionId: selection.remoteSessionId } : {}),
    ...(selection.remoteTarget ? { remoteTarget: selection.remoteTarget } : {}),
  });
  if (!selection.branchSlug.trim() || !selection.instruction.trim()) throw new Error("Enter a branch name and your instruction before starting.");
  const { issue, prompt } = await deps.source.prepare(selection.reviewed, selection.instruction);
  if (!isCurrent()) throw new Error("The selected workspace changed. No worktree was created.");
  const created = await deps.git.createWorktree({
    workspacePath: selection.workspacePath,
    ...(workspaceIdentity ? { workspaceIdentity } : {}),
    title: selection.branchSlug.trim(),
    baseRef: selection.baseRef.trim() || "HEAD",
    copyIncludedFiles: false,
    carryUncommittedChanges: false,
    createdBy: "user",
  });
  const childIdentity = remoteRoute ? buildRemoteWorkspaceIdentity(created.worktreePath, remoteRoute.target) : undefined;
  // The link lets the Git pane offer the status comment when this task ends; a failure here keeps the task.
  await deps.links?.recordTaskLink({
    workspacePath: created.worktreePath,
    ...(childIdentity ? { workspaceIdentity: childIdentity } : {}),
    issueId: issue.id,
    identifier: issue.identifier,
    url: issue.url,
    ...(created.branch ? { branch: created.branch } : {}),
    source: deps.source.source,
  }).catch(() => undefined);
  return {
    created,
    launch: {
      workspacePath: created.worktreePath,
      ...(childIdentity && remoteRoute ? { workspaceIdentity: childIdentity, remoteSessionId: remoteRoute.sessionId } : {}),
      prompt,
      submit: true,
    },
  };
}
