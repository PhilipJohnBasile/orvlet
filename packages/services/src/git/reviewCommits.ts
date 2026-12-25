// The One commit picker's branch comparison and a host commit link's local resolution
// (specs/review-and-diff.md). Read-only: rev-parse, merge-base, log and rev-list only.
import {
  parseRevisionTarget,
  reviewBranchCommitsRequestSchema,
  reviewCommitRequestSchema,
  REVISION_REVIEW_COMMIT_LIMIT,
  type ReviewBranchCommit,
  type ReviewBranchCommitsRequest,
  type ReviewBranchCommitsResult,
  type ReviewCommitRequest,
  type ReviewCommitResult,
} from "@orvlet/shared";
import type { GitCommandProvider } from "./providers/gitCommandProvider.js";
import { gitLocalText } from "./gitLocalRepository.js";
import {
  defaultBranch,
  failure,
  FULL_COMMIT,
  requireCommit,
  RevisionReviewError,
  upstreamOfHead,
  verifyCommit,
  type Run,
} from "./revisionReview.js";

const TIMEOUT_MS = 60_000;

function requireReviewBase(value: string): string {
  const parsed = parseRevisionTarget(value);
  if (!parsed.ok || parsed.target.kind !== "single") {
    throw new RevisionReviewError(`"${value}" is not a branch, tag or commit in this repository.`);
  }
  return parsed.target.rev;
}

/**
 * The branch's comparison base: the explicit base when given, else the upstream, else the default
 * branch. A branch with neither has no comparison and is compared with itself.
 */
async function resolveComparisonBase(
  run: Run,
  explicitBaseRef?: string,
): Promise<{ baseRef: string | null; baseCommit: string }> {
  if (explicitBaseRef !== undefined && explicitBaseRef.trim() !== "") {
    const rev = requireReviewBase(explicitBaseRef.trim());
    const base = await verifyCommit(run, rev);
    if (!base) throw new RevisionReviewError(`"${rev}" is not a branch or commit in this repository.`);
    const merge = await run(["merge-base", "--end-of-options", base, "HEAD"]);
    if (merge.exitCode !== 0 || !merge.stdout.trim()) {
      throw new RevisionReviewError(`"${rev}" and HEAD have no common history.`);
    }
    return { baseRef: rev, baseCommit: merge.stdout.trim() };
  }
  const head = await requireCommit(run, "HEAD");
  const branchResult = await run(["rev-parse", "--abbrev-ref", "HEAD"]);
  const branch = branchResult.exitCode === 0 ? branchResult.stdout.trim() : "HEAD";
  const upstream = await upstreamOfHead(run);
  const fallback = await defaultBranch(run);
  const candidate = upstream ?? (fallback && fallback !== branch ? fallback : null);
  if (!candidate) return { baseRef: null, baseCommit: head };
  const base = await verifyCommit(run, candidate);
  if (!base) return { baseRef: null, baseCommit: head };
  const merge = await run(["merge-base", "--end-of-options", base, head]);
  if (merge.exitCode !== 0 || !merge.stdout.trim()) {
    throw new RevisionReviewError(`"${candidate}" and HEAD have no common history.`);
  }
  return { baseRef: candidate, baseCommit: merge.stdout.trim() };
}

/** Parses `git log -z --format=%H%x00%s%x00%cI` into commits, newest first. */
function parseBranchCommitLog(stdout: string): ReviewBranchCommit[] {
  const fields = stdout.split("\0");
  const complete = fields.length - 1;
  const commits: ReviewBranchCommit[] = [];
  for (let index = 0; index + 2 < complete; index += 3) {
    const sha = fields[index] ?? "";
    const subject = fields[index + 1] ?? "";
    const committedAt = fields[index + 2] ?? "";
    if (!FULL_COMMIT.test(sha) || !committedAt) {
      throw new RevisionReviewError("Git could not read the branch commit metadata.");
    }
    commits.push({
      sha: sha.toLowerCase(),
      subject: gitLocalText(subject).trimEnd().slice(0, 300),
      committedAt,
    });
  }
  return commits;
}

/**
 * The newest 100 commits of the branch comparison (`merge-base(base, HEAD)..HEAD`), for the
 * One commit picker. Read-only: no fetch, checkout or working-tree change.
 */
export async function readReviewBranchCommits(
  provider: GitCommandProvider,
  request: ReviewBranchCommitsRequest,
): Promise<ReviewBranchCommitsResult> {
  request = reviewBranchCommitsRequestSchema.parse(request);
  const cwd = request.workspacePath;
  const run: Run = (args, options) =>
    provider.run({ cwd, args, timeoutMs: TIMEOUT_MS, ...(options?.maxOutputBytes ? { maxOutputBytes: options.maxOutputBytes } : {}) });
  const top = await run(["rev-parse", "--show-toplevel"]);
  if (top.exitCode !== 0) throw new RevisionReviewError("This folder is not a Git repository.");
  const unborn = await run(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
  if (unborn.exitCode !== 0) {
    return { commits: [], truncated: false, baseRef: null, baseCommit: "HEAD" };
  }
  const head = unborn.stdout.trim();
  const { baseRef, baseCommit } = await resolveComparisonBase(run, request.baseRef);
  const historyFallback = baseCommit === head;
  const result = await run(
    [
      "-c",
      "log.showSignature=false",
      "log",
      "-z",
      "--no-notes",
      "--no-show-signature",
      "--no-color",
      "--format=%H%x00%<(300,trunc)%s%x00%cI",
      `--max-count=${REVISION_REVIEW_COMMIT_LIMIT + 1}`,
      historyFallback ? head : `${baseCommit}..${head}`,
    ],
    { maxOutputBytes: 128 * 1024 },
  );
  if (result.exitCode !== 0 && !result.outputTruncated) {
    throw new RevisionReviewError(`Git could not list the branch commits: ${failure(result)}`);
  }
  const commits = parseBranchCommitLog(result.stdout);
  if (result.outputTruncated && commits.length === 0) {
    throw new RevisionReviewError("Branch commit metadata exceeds the response limit.");
  }
  return {
    commits: commits.slice(0, REVISION_REVIEW_COMMIT_LIMIT),
    truncated: result.outputTruncated || commits.length > REVISION_REVIEW_COMMIT_LIMIT,
    baseRef,
    baseCommit,
    ...(historyFallback ? { historyFallback: true } : {}),
  };
}

/**
 * Resolves a host commit link in the workspace repository, on any branch. Only reads the commit
 * object: a missing commit is `local: false`, never fetched.
 */
export async function readReviewCommit(
  provider: GitCommandProvider,
  request: ReviewCommitRequest,
): Promise<ReviewCommitResult> {
  request = reviewCommitRequestSchema.parse(request);
  const input = request.commit.trim();
  if (!FULL_COMMIT.test(input)) {
    throw new RevisionReviewError("The link does not name a full commit id.");
  }
  const cwd = request.workspacePath;
  const run: Run = (args, options) =>
    provider.run({ cwd, args, timeoutMs: TIMEOUT_MS, ...(options?.maxOutputBytes ? { maxOutputBytes: options.maxOutputBytes } : {}) });
  const top = await run(["rev-parse", "--show-toplevel"]);
  if (top.exitCode !== 0) throw new RevisionReviewError("This folder is not a Git repository.");
  const resolved = await run([
    "rev-parse",
    "--verify",
    "--quiet",
    "--end-of-options",
    `${input}^{commit}`,
  ]);
  if (resolved.exitCode !== 0) return { local: false, commit: null, parent: null };
  const commit = resolved.stdout.trim().toLowerCase();
  // Read only the parent IDs; a multi-megabyte body or signature never enters this response.
  const parents = await run(["rev-list", "--parents", "--no-abbrev-commit", "--max-count=1", commit], { maxOutputBytes: 128 * 1024 });
  if (parents.outputTruncated || parents.exitCode !== 0) {
    throw new RevisionReviewError(`Git could not read commit parents: ${failure(parents)}`);
  }
  const fields = parents.stdout.trim().split(/\s+/u);
  if (fields[0] !== commit || fields.slice(1).some((value) => !FULL_COMMIT.test(value))) {
    throw new RevisionReviewError("Git could not read the commit parents.");
  }
  const parent = fields[1]?.toLowerCase() ?? null;
  return { local: true, commit, parent };
}
