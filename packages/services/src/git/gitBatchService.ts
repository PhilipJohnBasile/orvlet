import { createHash } from "node:crypto";
import {
  gitBatchPlanSchema, gitBatchResultSchema, gitBatchRunSchema, gitBatchTargetSchema,
  type GitBatchResult, type GitBatchTarget,
} from "@orvlet/shared";
import { currentOfflineModeState } from "@orvlet/shared/offline-guard";
import { OFFLINE_ERROR_MESSAGE } from "@orvlet/shared/offline-mode";
import { createGitLocalRepository, gitLocalSuccess } from "./gitLocalRepository.js";
import { readCurrentBranch, readOperationInProgress } from "./gitOperationState.js";
import { createGitCommandProvider, type GitCommandProvider } from "./providers/gitCommandProvider.js";
import type { GitCliRepo } from "./repo/gitCliTypes.js";
import type { IGitBatchService } from "./gitBatch.js";

/** A batch is a renderer projection; this owner admits exactly one repository mutation. */
export function createGitBatchService(options: { repo: GitCliRepo; commandProvider?: GitCommandProvider }): IGitBatchService {
  const commands = options.commandProvider ?? createGitCommandProvider();
  const resolve = createGitLocalRepository({ ...options, commandProvider: commands, operationName: "batch Git", refreshLabel: "the batch preview" });
  const active = new Set<string>();
  async function inspect(input: GitBatchTarget) {
    const target = gitBatchTargetSchema.parse(input), repository = await resolve(target.workspacePath);
    async function read(args: string[], optional = false) {
      const result = await repository.run(args, 128 * 1024);
      if (optional && result.exitCode !== 0 && !result.timedOut && !result.outputTruncated) return "";
      gitLocalSuccess(result, "inspecting the batch repository"); return result.stdout.trim();
    }
    const branch = await readCurrentBranch(repository.run);
    const head = await read(["rev-parse", "--verify", "HEAD^{commit}"], true) || null;
    const remotes = (await read(["remote"])).split("\n").filter(Boolean);
    const remoteURLs = remotes.includes(target.remoteName) ? await read(["remote", "get-url", "--all", "--", target.remoteName]) : "";
    const fetchRefspecs = (await read(["config", "--get-all", `remote.${target.remoteName}.fetch`], true)).split("\n").filter(Boolean);
    const fetchPrune = await read(["config", "--bool", "--get", "fetch.prune"], true);
    const remotePrune = await read(["config", "--bool", "--get", `remote.${target.remoteName}.prune`], true);
    const fetchPruneTags = await read(["config", "--bool", "--get", "fetch.pruneTags"], true);
    const remotePruneTags = await read(["config", "--bool", "--get", `remote.${target.remoteName}.pruneTags`], true);
    const safeMapping = fetchRefspecs.some((refspec) => !refspec.startsWith("^")) && fetchRefspecs.every((refspec) => {
      if (/^\^refs\/heads\/[^:]+$/u.test(refspec)) return true;
      const pair = refspec.replace(/^\+/u, "").split(":");
      return pair.length === 2 && pair[0]!.startsWith("refs/heads/") && pair[1]!.startsWith(`refs/remotes/${target.remoteName}/`)
        && pair[1]!.length > `refs/remotes/${target.remoteName}/`.length;
    });
    const remoteReferences = await read(["for-each-ref", "--format=%(refname)%00%(symref)", `refs/remotes/${target.remoteName}/`]);
    const unsafeSymbolicReference = remoteReferences.split("\n").some((line) => {
      const destination = line.split("\0")[1];
      return destination && !destination.startsWith(`refs/remotes/${target.remoteName}/`);
    });
    const mappingBlocked = !safeMapping || unsafeSymbolicReference ? "The configured fetch mappings must target only this remote's remote-tracking references. Review the remote configuration before continuing."
      : fetchPruneTags === "true" || remotePruneTags === "true" ? "Tag pruning is configured. Batch Git refuses configuration that could delete local tags; review the pruning settings before continuing." : null;
    const upstreamRemote = branch ? await read(["config", "--get", `branch.${branch}.remote`], true) : "";
    const upstreamRef = branch ? await read(["config", "--get", `branch.${branch}.merge`], true) : "";
    const upstreamBranch = upstreamRemote === target.remoteName && upstreamRef.startsWith("refs/heads/") ? upstreamRef.slice(11) : null;
    const status = await read(["status", "--porcelain=v1", "-z", "--untracked-files=all"]);
    const operation = await readOperationInProgress(repository.gitDirectory);
    const pullBlocked = mappingBlocked ?? (!remoteURLs ? "Choose an existing remote." : !branch || !head ? "Pull requires a checked-out branch with an initial commit."
      : !upstreamBranch ? "The branch needs an upstream on the selected remote."
      : operation ? `A ${operation} is in progress.` : status ? "Commit or stash all changes and untracked files before pulling." : null);
    await repository.assertIdentity(repository);
    const stateHash = createHash("sha256").update(JSON.stringify({ repositoryId: repository.repositoryId, branch, head, remote: target.remoteName, remoteURLs, fetchRefspecs, remoteReferences, fetchPrune, remotePrune, fetchPruneTags, remotePruneTags, upstreamRemote, upstreamRef, status, operation })).digest("hex");
    const plan = gitBatchPlanSchema.parse({ target, repoRoot: repository.repoRoot, repositoryId: repository.repositoryId, stateHash, branch, upstreamBranch, head, remotes, pullBlocked });
    return { repository, plan, mappingBlocked };
  }
  return {
    async inspectBatchRepository(input) { return (await inspect(input)).plan; },
    async runBatchRepository(input) {
      const request = gitBatchRunSchema.parse(input);
      const { action, expectedRepositoryId, expectedStateHash, ...target } = request;
      const first = await inspect(target), lock = first.repository.commonDirectory;
      const result = (status: GitBatchResult["status"], message: string, afterHead = first.plan.head) => gitBatchResultSchema.parse({ action, repositoryId: first.plan.repositoryId, status, beforeHead: first.plan.head, afterHead, message });
      if (active.has(lock)) return result("refused", "Another batch Git operation is active for this repository. Retry explicitly after it finishes.");
      active.add(lock);
      try {
        if (currentOfflineModeState()?.isOffline()) return result("refused", OFFLINE_ERROR_MESSAGE);
        const { repository, plan, mappingBlocked } = await inspect(target);
        if (plan.repositoryId !== expectedRepositoryId || plan.stateHash !== expectedStateHash)
          return result("refused", "The repository, branch, remote or working state changed. Refresh its preview before continuing.");
        if (!plan.remotes.includes(target.remoteName)) return result("refused", "Choose an existing remote.");
        if (mappingBlocked) return result("refused", mappingBlocked);
        if (action === "pull" && plan.pullBlocked) return result("refused", plan.pullBlocked);
        const args = action === "fetch"
          ? ["fetch", "--no-tags", "--no-recurse-submodules", "--", target.remoteName]
          : ["pull", "--ff-only", "--no-rebase", "--no-autostash", "--no-tags", "--no-recurse-submodules", "--", target.remoteName, plan.upstreamBranch!];
        // Trust rejection happens before this one process starts; the existing UI gate asks once.
        const execution = await commands.run({ cwd: repository.repoRoot, args, trust: "user-action", workspace: {
          workspacePath: target.workspacePath, ...(target.workspaceIdentity ? { workspaceIdentity: target.workspaceIdentity } : {}),
        }, timeoutMs: 60_000, maxOutputBytes: 64 * 1024 });
        options.repo.invalidate(target.workspacePath);
        let afterHead: string | null = null;
        try { const head = await repository.run(["rev-parse", "--verify", "HEAD^{commit}"]); if (head.exitCode === 0 && !head.timedOut && !head.outputTruncated) afterHead = head.stdout.trim(); } catch { /* The command result remains visible if readback fails. */ }
        if (execution.timedOut || execution.outputTruncated || execution.exitCode !== 0)
          return result("failed", `${action === "pull" ? "Pull" : "Fetch"} ${execution.timedOut ? "timed out" : execution.outputTruncated ? "exceeded its output limit" : "failed"}. Remote-tracking refs may have changed. ${action === "pull" ? "Check branch divergence and remote access; only fast-forward updates are permitted." : "Check remote access."} No automatic retry was performed.`, afterHead);
        return result("completed", action === "fetch" ? "Fetched the selected remote; the checkout was not updated." : "Pulled the selected upstream with fast-forward-only updates.", afterHead);
      } finally { active.delete(lock); }
    },
  };
}
