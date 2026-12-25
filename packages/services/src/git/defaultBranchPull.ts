// Keep the default branch current (specs/worktrees.md, "Keep the default branch current", row 3040).
// Fast-forwards a project's checkout from its configured upstream only when it is on the remote's
// default branch, clean, and has no local commits; otherwise it skips and says why. It never
// merges, rebases, stashes, forces or retries, and it does nothing while Work offline is on or a
// task is running. The actual fast-forward is the batch service's `pull --ff-only`.
import {
  gitDefaultBranchPullRequestSchema,
  gitDefaultBranchPullResultSchema,
  type GitDefaultBranchPullRequest,
  type GitDefaultBranchPullResult,
} from "@orvlet/shared";
import { currentOfflineModeState } from "@orvlet/shared/offline-guard";
import { createGitCommandProvider, type GitCommandProvider } from "./providers/gitCommandProvider.js";
import type { IGitBatchService } from "./gitBatch.js";

export interface GitDefaultBranchPullService {
  autoPullDefaultBranch(request: GitDefaultBranchPullRequest): Promise<GitDefaultBranchPullResult>;
}

export function createGitDefaultBranchPullService(options: {
  batch: IGitBatchService;
  commandProvider?: GitCommandProvider;
  /** Work offline; defaults to the process's offline guard. Tests inject it. */
  isOffline?: () => boolean;
}): GitDefaultBranchPullService {
  const commands = options.commandProvider ?? createGitCommandProvider();
  const active = new Set<string>();

  return {
    async autoPullDefaultBranch(input) {
      const request = gitDefaultBranchPullRequestSchema.parse(input);
      const result = (
        status: GitDefaultBranchPullResult["status"],
        message: string,
        extra: Partial<GitDefaultBranchPullResult> = {},
      ): GitDefaultBranchPullResult =>
        gitDefaultBranchPullResultSchema.parse({ status, message, branch: null, beforeHead: null, afterHead: null, ...extra });
      const read = async (args: string[]): Promise<string | null> => {
        const execution = await commands.run({ cwd: request.workspacePath, args, trust: "read", timeoutMs: 15_000, maxOutputBytes: 16 * 1024 });
        return execution.exitCode === 0 && !execution.timedOut ? execution.stdout.trim() : null;
      };

      if (request.taskRunning) return result("skipped", "A task in this project is running, so the default branch was not updated. It is checked again the next time the project opens.");
      if ((options.isOffline ?? (() => currentOfflineModeState()?.isOffline() === true))()) return result("skipped", "Work offline is on, so the default branch was not updated.");
      if (active.has(request.workspacePath)) return result("skipped", "The default branch is already being updated.");
      active.add(request.workspacePath);
      try {
        const branch = await read(["symbolic-ref", "--quiet", "--short", "HEAD"]);
        if (!branch) return result("skipped", "This checkout is not on a branch, so the default branch was not updated.");
        // A branch with no upstream of its own is judged against origin, so the reason names the real problem.
        const configured = await read(["config", "--get", `branch.${branch}.remote`]);
        const remote = configured && configured !== "." ? configured : (await read(["remote"]))?.split("\n").includes("origin") ? "origin" : null;
        if (!remote) return result("skipped", `Branch ${branch} has no remote, so it was not updated.`, { branch });
        const defaultHead = await read(["symbolic-ref", "--quiet", "--short", `refs/remotes/${remote}/HEAD`]);
        const defaultBranch = defaultHead?.startsWith(`${remote}/`) ? defaultHead.slice(remote.length + 1) : null;
        if (!defaultBranch) return result("skipped", `Orvlet could not tell which branch is the default of ${remote}, so nothing was updated.`, { branch });
        if (branch !== defaultBranch) return result("skipped", `The checkout is on ${branch}, not the default branch ${defaultBranch}, so nothing was updated.`, { branch });
        if (!configured || configured === ".") return result("skipped", `${defaultBranch} has no upstream configured, so it was not updated.`, { branch });
        const target = {
          workspacePath: request.workspacePath,
          ...(request.workspaceIdentity ? { workspaceIdentity: request.workspaceIdentity } : {}),
          ...(request.remoteSessionId ? { remoteSessionId: request.remoteSessionId } : {}),
          remoteName: remote,
        };
        const plan = await options.batch.inspectBatchRepository(target);
        if (plan.pullBlocked) {
          return result("skipped", `${defaultBranch} was not updated: ${plan.pullBlocked}`, { branch, beforeHead: plan.head });
        }
        if (plan.upstreamBranch !== defaultBranch) {
          return result("skipped", `${defaultBranch} tracks ${plan.upstreamBranch ?? "no branch"}, not the remote default, so it was not updated.`, { branch, beforeHead: plan.head });
        }
        const ahead = await read(["rev-list", "--count", `${remote}/${defaultBranch}..HEAD`]);
        if (ahead === null) return result("skipped", `Orvlet could not compare ${defaultBranch} with ${remote}/${defaultBranch}, so nothing was updated.`, { branch, beforeHead: plan.head });
        if (Number(ahead) > 0) {
          return result("skipped", `${defaultBranch} has ${ahead} local commit${ahead === "1" ? "" : "s"} that ${remote}/${defaultBranch} does not, so it was not updated.`, { branch, beforeHead: plan.head });
        }
        const run = await options.batch.runBatchRepository({
          ...target,
          action: "pull",
          expectedRepositoryId: plan.repositoryId,
          expectedStateHash: plan.stateHash,
        });
        if (run.status === "refused") return result("skipped", run.message, { branch, beforeHead: run.beforeHead });
        if (run.status === "failed") return result("failed", run.message, { branch, beforeHead: run.beforeHead, afterHead: run.afterHead });
        const moved = run.beforeHead !== run.afterHead;
        return result(
          moved ? "updated" : "current",
          moved ? `Fast-forwarded ${defaultBranch} from ${remote}.` : `${defaultBranch} is already up to date with ${remote}.`,
          { branch, beforeHead: run.beforeHead, afterHead: run.afterHead },
        );
      } catch (error) {
        return result("skipped", `The default branch was not updated: ${error instanceof Error ? error.message : String(error)}`);
      } finally {
        active.delete(request.workspacePath);
      }
    },
  };
}
