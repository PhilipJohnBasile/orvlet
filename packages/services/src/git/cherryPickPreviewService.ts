// Cherry-pick dry run and cherry-pick (specs/git-conflict-preview.md, "Cherry-pick dry run").
// Each step is a real `git merge-tree --merge-base=<parent>` in disposable storage; clean steps
// become disposable commits so later steps see earlier ones. The user's repository is untouched.
import {
  gitCherryPickPreviewRequestSchema,
  gitCherryPickPreviewResultSchema,
  gitCherryPickRequestSchema,
  gitCherryPickResultSchema,
  type GitCherryPickPreviewRequest,
  type GitCherryPickPreviewResult,
  type GitCherryPickPreviewStep,
  type GitCherryPickRequest,
  type GitCherryPickResult,
} from "@orvlet/shared";
import { gitLocalSuccess, gitLocalText, type GitLocalRepository } from "./gitLocalRepository.js";
import { withIsolatedMergeStorage } from "./conflictPreviewSandbox.js";
import {
  assertSupportedCommittedAttributes,
  readConflictPreviewPolicy,
  UnsupportedConflictPreview,
} from "./conflictPreviewPolicy.js";
import { parseGitConflictPreview } from "./conflictPreviewParser.js";
import {
  createBackupRef,
  describeGitFailure,
  readConflictedPaths,
  readHeadCommit,
  readOperationInProgress,
  requireCleanTree,
  requireNoOperation,
} from "./gitOperationState.js";

type ResolveRepository = (workspacePath: string) => Promise<GitLocalRepository>;

/** The single parent of each commit; merge and root commits are refused as unsupported. */
async function readParents(repository: GitLocalRepository, commits: readonly string[]): Promise<string[]> {
  const parents: string[] = [];
  for (const commit of commits) {
    const result = await repository.run(["rev-list", "--parents", "-n", "1", `${commit}^{commit}`]);
    gitLocalSuccess(result, "reading the selected commits");
    const ids = result.stdout.trim().split(/\s+/u);
    if (ids.length === 1) throw new UnsupportedConflictPreview("The first commit of a repository cannot be cherry-picked here.");
    if (ids.length > 2) throw new UnsupportedConflictPreview("Merge commits need a mainline parent; cherry-pick preview supports ordinary commits.");
    parents.push(ids[1]!);
  }
  return parents;
}

export function createCherryPickPreviewService(options: { resolve: ResolveRepository }) {
  return {
    async previewCherryPick(input: GitCherryPickPreviewRequest): Promise<GitCherryPickPreviewResult> {
      const request = gitCherryPickPreviewRequestSchema.parse(input);
      const outcome = (status: GitCherryPickPreviewResult["status"], reason: string, steps: GitCherryPickPreviewStep[] = []) =>
        gitCherryPickPreviewResultSchema.parse({
          headCommitId: request.headCommitId,
          status,
          reason: gitLocalText(reason),
          steps,
          computedAt: Date.now(),
        });
      const repository = await options.resolve(request.workspacePath);
      if ((await readHeadCommit(repository.run)) !== request.headCommitId) {
        return outcome("stale", "HEAD moved since the preview was requested. Refresh and preview again.");
      }
      let steps: GitCherryPickPreviewStep[];
      try {
        const parents = await readParents(repository, request.commits);
        const policy = await readConflictPreviewPolicy(repository);
        steps = await withIsolatedMergeStorage(repository, request.headCommitId, policy.config, async (run) => {
          const results: GitCherryPickPreviewStep[] = [];
          let current = request.headCommitId;
          for (const [index, commit] of request.commits.entries()) {
            if (results.some((step) => step.status === "conflicts")) {
              results.push({ commitId: commit, status: "not-computed", conflicts: [], messages: [] });
              continue;
            }
            await assertSupportedCommittedAttributes(run, current, commit);
            const merged = await run([
              "merge-tree", "--write-tree", "--messages", "--name-only", "-z",
              `--merge-base=${parents[index]!}`, current, commit,
            ]);
            if (merged.timedOut || merged.outputTruncated || (merged.exitCode !== 0 && merged.exitCode !== 1)) {
              gitLocalSuccess(merged, "computing the cherry-pick preview (Git 2.40 or newer is required)");
            }
            const parsed = parseGitConflictPreview(merged.stdout, merged.exitCode!);
            results.push({
              commitId: commit,
              status: parsed.status === "clean" ? "clean" : "conflicts",
              conflicts: parsed.conflicts,
              messages: parsed.messages,
            });
            if (parsed.status !== "clean") continue;
            const tree = merged.stdout.split("\0")[0]!;
            const committed = await run([
              "-c", "user.name=Orvlet preview", "-c", "user.email=preview@orvlet.invalid",
              "commit-tree", tree, "-p", current, "-m", "Orvlet cherry-pick preview",
            ]);
            gitLocalSuccess(committed, "recording a preview step");
            current = committed.stdout.trim();
          }
          return results;
        });
      } catch (error) {
        if (error instanceof UnsupportedConflictPreview) return outcome("unsupported", error.message);
        throw error;
      }
      if ((await readHeadCommit((await options.resolve(request.workspacePath)).run)) !== request.headCommitId) {
        return outcome("stale", "HEAD moved during the preview. Refresh and preview again.", steps);
      }
      const conflicted = steps.find((step) => step.status === "conflicts");
      return outcome(
        conflicted ? "conflicts" : "clean",
        conflicted
          ? `Cherry-picking ${conflicted.commitId.slice(0, 7)} would stop on conflicts. Your checkout is unchanged.`
          : `All ${steps.length} commit${steps.length === 1 ? "" : "s"} apply cleanly to HEAD. Uncommitted changes are excluded.`,
        steps,
      );
    },

    async cherryPickCommits(input: GitCherryPickRequest): Promise<GitCherryPickResult> {
      const request = gitCherryPickRequestSchema.parse(input);
      const repository = await options.resolve(request.workspacePath);
      await requireNoOperation(repository.gitDirectory);
      const head = await readHeadCommit(repository.run);
      if (head !== request.expectedHead) throw new Error("HEAD moved since the preview. Preview again before cherry-picking.");
      await requireCleanTree(repository.run, "cherry-picking");
      await readParents(repository, request.commits).catch((error: unknown) => {
        throw new Error(error instanceof Error ? error.message : String(error));
      });
      const backupRef = await createBackupRef(repository.run, "cherry-pick", head);
      const result = await repository.run(["cherry-pick", "-x", "--allow-empty", ...request.commits], 1024 * 1024, { GIT_EDITOR: ":" });
      if (result.timedOut || result.outputTruncated) gitLocalSuccess(result, "cherry-picking");
      const inProgress = (await readOperationInProgress(repository.gitDirectory)) === "cherry-pick";
      if (result.exitCode !== 0 && !inProgress) {
        throw new Error(`Git could not cherry-pick. ${describeGitFailure(result.stderr, result.stdout)}`);
      }
      const conflictedPaths = inProgress ? await readConflictedPaths(repository.run) : [];
      return gitCherryPickResultSchema.parse({
        status: inProgress ? "conflicts" : "completed",
        headCommitId: await readHeadCommit(repository.run),
        backupRef,
        conflictedPaths,
        message: inProgress
          ? `Git stopped on conflicts in ${conflictedPaths.length} file${conflictedPaths.length === 1 ? "" : "s"}. Resolve them in the Git pane, then Continue or Abort.`
          : `Cherry-picked ${request.commits.length} commit${request.commits.length === 1 ? "" : "s"}. The previous tip is saved as ${backupRef}.`,
      });
    },
  };
}
export type CherryPickPreviewService = ReturnType<typeof createCherryPickPreviewService>;
