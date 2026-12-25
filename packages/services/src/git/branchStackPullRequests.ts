// Opens the pull requests of a branch stack (specs/git-branch-stacks.md, "Pull requests"): one pull
// request per branch below the chosen root, each with `base = parent`, and an existing open pull
// request has its base moved to the stack's parent instead of a second one being opened. Nothing is
// pushed; the branches must already be on the remote.
import {
  branchStackChain,
  gitBranchStackPullRequestsRequestSchema,
  gitBranchStackPullRequestsResultSchema,
  type GitBranchStackPullRequest,
  type GitBranchStackPullRequestsResult,
  type GitBranchStackState,
  type GitHubBranchPullRequestEntry,
  type GitHubBranchPullRequestOutcome,
  type GitHubBranchPullRequestsRequest,
  type GitHubResult,
} from "@orvlet/shared";
import { readBranchSubject, type GitBranchStackResolve } from "./branchStackGit.js";

/** The forge route the publisher needs: GitHub today, through `gh` or a saved token. */
export interface BranchStackPullRequestForge {
  createPullRequestsForBranches(
    request: GitHubBranchPullRequestsRequest,
  ): Promise<GitHubResult<GitHubBranchPullRequestOutcome[]>>;
}

export interface GitBranchStackPullRequestPublisher {
  openBranchStackPullRequests(input: unknown): Promise<GitBranchStackPullRequestsResult>;
}

function summarize(
  rootBranch: string,
  pullRequests: readonly GitBranchStackPullRequest[],
  draft: boolean,
): string {
  const label = (pull: GitBranchStackPullRequest) =>
    `${pull.branch} → ${pull.parentBranch} (#${pull.number})`;
  const created = pullRequests.filter((pull) => pull.action === "created");
  const updated = pullRequests.filter((pull) => pull.action === "updated");
  const unchanged = pullRequests.filter((pull) => pull.action === "unchanged");
  const parts: string[] = [];
  if (created.length > 0) {
    parts.push(
      `Opened ${created.length} ${draft ? "draft " : ""}pull request${created.length === 1 ? "" : "s"} from ${rootBranch}: ${created.map(label).join(", ")}.`,
    );
  }
  if (updated.length > 0) {
    parts.push(
      `Updated the base of ${updated.length} existing pull request${updated.length === 1 ? "" : "s"}: ${updated.map(label).join(", ")}.`,
    );
  }
  if (unchanged.length > 0) {
    parts.push(
      `${unchanged.length} pull request${unchanged.length === 1 ? " is" : "s are"} already open on the stack's base.`,
    );
  }
  return parts.join(" ").slice(0, 4096);
}

export function createGitBranchStackPullRequestPublisher(options: {
  resolve: GitBranchStackResolve;
  getState(input: unknown): Promise<GitBranchStackState>;
  forge: BranchStackPullRequestForge;
}): GitBranchStackPullRequestPublisher {
  return {
    async openBranchStackPullRequests(input) {
      const request = gitBranchStackPullRequestsRequestSchema.parse(input);
      const state = await options.getState({
        workspacePath: request.workspacePath,
        ...(request.workspaceIdentity ? { workspaceIdentity: request.workspaceIdentity } : {}),
      });
      if (
        state.operation &&
        !["completed", "aborted"].includes(state.operation.status)
      ) {
        throw new Error("Finish or abort the active branch restack before opening pull requests.");
      }
      const root = state.branches.find((entry) => entry.branch === request.rootBranch);
      if (!root) throw new Error(`Local branch ${request.rootBranch} no longer exists.`);
      const chain = branchStackChain(state.branches, request.rootBranch);
      if (chain.length === 0) {
        throw new Error(
          `Choose a branch that has dependent branches. ${request.rootBranch} has none, so there is no stack to open.`,
        );
      }
      const repository = await options.resolve(request.workspacePath);
      await repository.assertIdentity(repository);
      const entries: GitHubBranchPullRequestEntry[] = [];
      for (const link of chain) {
        entries.push({
          head: link.branch,
          base: link.parentBranch,
          title: await readBranchSubject(repository, link.branch),
          body: `Part of the ${request.rootBranch} stack: ${link.branch} builds on ${link.parentBranch}.\n`,
        });
      }
      const result = await options.forge.createPullRequestsForBranches({
        workspacePath: request.workspacePath,
        ...(request.workspaceIdentity ? { workspaceIdentity: request.workspaceIdentity } : {}),
        entries,
        draft: request.draft,
      });
      if (!result.ok) throw new Error(result.error.message);
      const pullRequests: GitBranchStackPullRequest[] = result.value.map((outcome) => ({
        branch: outcome.head,
        parentBranch: outcome.base,
        action: outcome.action,
        number: outcome.number,
        url: outcome.url,
      }));
      return gitBranchStackPullRequestsResultSchema.parse({
        rootBranch: request.rootBranch,
        pullRequests,
        message: summarize(request.rootBranch, pullRequests, request.draft),
      });
    },
  };
}
