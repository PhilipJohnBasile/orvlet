import type { IGitService } from "@orvlet/services";
import type { GitBranchMutationIssue, GitBranchMutationResult, GitIdentity } from "@orvlet/shared";
import {
  buildGitBranchCommitPreviewFiles,
  getPrimaryGitBranchIssue,
  getGitBranchCommitTotals,
  isGitBranchCommitAssistIssue,
  selectGitBranchAffectedFiles,
  type GitBranchCommitPreviewFile,
} from "@/git-branch-switcher/display.js";
import { getErrorMessage } from "@/lib/errorMessage.js";
import { logger } from "@/logger.js";

export type GitBranchSwitchAssistDialogStep = "blocked" | "commit";

export interface GitBranchSwitchAssistState {
  targetBranchName: string;
  currentBranchName: string | null;
  issue: GitBranchMutationIssue;
  affectedFiles: GitBranchCommitPreviewFile[];
  commitFiles: GitBranchCommitPreviewFile[];
  stagePaths: string[];
  fileCount: number;
  totalAdded: number;
  totalRemoved: number;
  identity: GitIdentity | null;
}

export function formatGitBranchIssuePathList(locale: string, paths: readonly string[]): string {
  if (paths.length === 0) {
    return "";
  }

  return new Intl.ListFormat(locale, {
    style: "short",
    type: "conjunction",
  }).format(paths);
}

export function hasGitCommitIdentity(identity: GitIdentity | null): boolean {
  return identity === null || (Boolean(identity.userName) && Boolean(identity.userEmail));
}

export async function buildGitBranchSwitchAssistState(options: {
  gitService: IGitService;
  workspacePath: string;
  workspaceIdentity?: string;
  result: GitBranchMutationResult;
}): Promise<GitBranchSwitchAssistState | null> {
  const issue = getPrimaryGitBranchIssue(options.result.issues);
  if (!issue || !isGitBranchCommitAssistIssue(issue.code) || !options.result.branchName) {
    return null;
  }

  const repository = {
    workspacePath: options.workspacePath,
    ...(options.workspaceIdentity ? { workspaceIdentity: options.workspaceIdentity } : {}),
  };
  const [unstagedChangesResult, stagedChangesResult, identityResult] = await Promise.allSettled([
    options.gitService.getChanges({
      ...repository,
      sourceId: "unstaged",
    }),
    options.gitService.getChanges({
      ...repository,
      sourceId: "staged",
    }),
    options.gitService.getIdentity(repository),
  ]);

  if (unstagedChangesResult.status === "rejected") {
    logger.warn("[GitBranchSwitcher] to read unstaged Changing failure", {
      workspacePath: options.workspacePath,
      error: getErrorMessage(unstagedChangesResult.reason),
    });
  }
  if (stagedChangesResult.status === "rejected") {
    logger.warn("[GitBranchSwitcher] to read staged Changing failure", {
      workspacePath: options.workspacePath,
      error: getErrorMessage(stagedChangesResult.reason),
    });
  }
  if (identityResult.status === "rejected") {
    logger.warn("[GitBranchSwitcher] Read submission identity failure", {
      workspacePath: options.workspacePath,
      error: getErrorMessage(identityResult.reason),
    });
  }

  const unstagedChanges =
    unstagedChangesResult.status === "fulfilled" ? unstagedChangesResult.value : [];
  const stagedChanges = stagedChangesResult.status === "fulfilled" ? stagedChangesResult.value : [];
  const commitFiles = buildGitBranchCommitPreviewFiles([...unstagedChanges, ...stagedChanges]);
  const affectedFiles = selectGitBranchAffectedFiles({
    files: commitFiles,
    issuePaths: issue.paths,
  });
  const stagePaths = Array.from(
    new Set([...commitFiles.map((file) => file.stagePath), ...(issue.paths ?? [])]),
  );
  const { fileCount, totalAdded, totalRemoved } = getGitBranchCommitTotals(commitFiles);

  return {
    targetBranchName: options.result.branchName,
    currentBranchName: options.result.summary.branchName,
    issue,
    affectedFiles,
    commitFiles,
    stagePaths,
    fileCount,
    totalAdded,
    totalRemoved,
    identity: identityResult.status === "fulfilled" ? identityResult.value : null,
  };
}
