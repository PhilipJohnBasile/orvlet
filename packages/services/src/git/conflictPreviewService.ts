import {
  GIT_CONFLICT_PREVIEW_MAX_TARGETS,
  gitConflictPreviewListRequestSchema,
  gitConflictPreviewObjectIdSchema,
  gitConflictPreviewRequestSchema,
  gitConflictPreviewResultSchema,
  gitConflictPreviewTargetsSchema,
  type GitConflictPreviewListRequest,
  type GitConflictPreviewRequest,
  type GitConflictPreviewResult,
} from "@orvlet/shared";
import type { GitCommandProvider } from "./providers/gitCommandProvider.js";
import type { GitCliRepo } from "./repo/gitCliTypes.js";
import {
  createGitLocalRepository,
  gitLocalSuccess,
  gitLocalText,
  type GitLocalRepository,
} from "./gitLocalRepository.js";
import { computeIsolatedConflictPreview } from "./conflictPreviewSandbox.js";
import { readConflictPreviewPolicy, UnsupportedConflictPreview } from "./conflictPreviewPolicy.js";

async function readHead(repository: GitLocalRepository) {
  const commit = await repository.run(["rev-parse", "--verify", "HEAD^{commit}"]);
  gitLocalSuccess(commit, "reading committed HEAD (an initial commit is required)");
  const headCommitId = gitConflictPreviewObjectIdSchema.parse(commit.stdout.trim());
  const ref = await repository.run(["symbolic-ref", "--quiet", "HEAD"]);
  if (ref.timedOut || ref.outputTruncated || (ref.exitCode !== 0 && ref.exitCode !== 1))
    gitLocalSuccess(ref, "reading the current branch");
  return { headCommitId, headRef: ref.exitCode === 0 ? ref.stdout.trim() : null };
}

async function assertPinned(repository: GitLocalRepository, request: GitConflictPreviewRequest) {
  await repository.assertIdentity(request);
  const head = await readHead(repository);
  const target = await repository.run(["rev-parse", "--verify", `${request.targetRef}^{commit}`]);
  gitLocalSuccess(target, "checking the selected target");
  if (
    head.headCommitId !== request.headCommitId ||
    head.headRef !== request.headRef ||
    target.stdout.trim() !== request.targetCommitId
  )
    throw new Error("HEAD or the target branch changed. Refresh targets and compute again.");
}

/** Git remains the sole authority. Each preview owns disposable object storage, never accepted repo state. */
export function createGitConflictPreviewService(options: {
  repo: GitCliRepo;
  commandProvider?: GitCommandProvider;
}) {
  const resolve = createGitLocalRepository({
    ...options,
    operationName: "conflict preview",
    refreshLabel: "preview targets",
  });
  return {
    async getConflictPreviewTargets(input: GitConflictPreviewListRequest) {
      const { workspacePath } = gitConflictPreviewListRequestSchema.parse(input);
      const repository = await resolve(workspacePath);
      const head = await readHead(repository);
      const refs = await repository.run(
        [
          "for-each-ref",
          `--count=${GIT_CONFLICT_PREVIEW_MAX_TARGETS + 1}`,
          "--sort=refname",
          "--format=%(refname)%00%(objectname)%00%(symref)%00",
          "refs/heads",
          "refs/remotes",
        ],
        1024 * 1024,
      );
      gitLocalSuccess(refs, "reading preview targets");
      if (refs.stdout && !refs.stdout.endsWith("\0\n"))
        throw new Error("Git returned incomplete target refs.");
      const records = refs.stdout ? refs.stdout.slice(0, -1).split("\n") : [];
      const targets = records
        .map((record) => {
          const fields = record.split("\0");
          if (fields.length !== 4 || fields[3] !== "")
            throw new Error("Git returned malformed target refs.");
          return {
            ref: fields[0]!,
            name: fields[0]!.replace(/^refs\/(heads|remotes)\//u, ""),
            commitId: fields[1]!,
            symbolic: fields[2] !== "",
          };
        })
        .filter((entry) => !entry.symbolic)
        .map(({ symbolic: _symbolic, ...entry }) => entry);
      return gitConflictPreviewTargetsSchema.parse({
        repoRoot: repository.repoRoot,
        gitDirectory: repository.gitDirectory,
        repositoryId: repository.repositoryId,
        ...head,
        targets: targets.slice(0, GIT_CONFLICT_PREVIEW_MAX_TARGETS),
        truncated: records.length > GIT_CONFLICT_PREVIEW_MAX_TARGETS,
      });
    },
    async previewBranchConflicts(input: GitConflictPreviewRequest) {
      const request = gitConflictPreviewRequestSchema.parse(input);
      const outcome = (
        status: GitConflictPreviewResult["status"],
        reason: string,
        details = {
          conflicts: [] as string[],
          messages: [] as GitConflictPreviewResult["messages"],
        },
      ) =>
        gitConflictPreviewResultSchema.parse({
          headCommitId: request.headCommitId,
          targetCommitId: request.targetCommitId,
          targetRef: request.targetRef,
          status,
          reason: gitLocalText(reason),
          ...details,
          computedAt: Date.now(),
        });
      const repository = await resolve(request.workspacePath);
      try {
        await assertPinned(repository, request);
      } catch (error) {
        return outcome(
          "stale",
          error instanceof Error
            ? error.message
            : "Repository state changed. Refresh preview targets.",
        );
      }
      let policy: Awaited<ReturnType<typeof readConflictPreviewPolicy>>;
      try {
        policy = await readConflictPreviewPolicy(repository);
      } catch (error) {
        if (error instanceof UnsupportedConflictPreview)
          return outcome("unsupported", error.message);
        throw error;
      }
      let computed: Awaited<ReturnType<typeof computeIsolatedConflictPreview>>;
      try {
        computed = await computeIsolatedConflictPreview(
          repository,
          request.headCommitId,
          request.targetCommitId,
          policy.config,
        );
      } catch (error) {
        if (error instanceof UnsupportedConflictPreview)
          return outcome("unsupported", error.message);
        throw error;
      }
      try {
        const current = await resolve(request.workspacePath);
        await assertPinned(current, request);
        if ((await readConflictPreviewPolicy(current)).fingerprint !== policy.fingerprint)
          throw new Error(
            "Merge policy changed during calculation. Refresh targets and compute again.",
          );
      } catch (error) {
        return outcome(
          "stale",
          error instanceof Error ? error.message : "Repository state changed during preview.",
        );
      }
      return outcome(
        computed.status,
        computed.status === "clean"
          ? "Git can merge these committed trees without conflicts. Uncommitted changes are excluded."
          : "Git found merge conflicts between these committed trees. Your checkout is unchanged.",
        computed,
      );
    },
  };
}
