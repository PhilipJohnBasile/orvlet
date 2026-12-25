// Git Graph filters, branch solo refs and upstream divergence (specs/git-graph-filter.md).
// Git applies every filter; the Host never filters an already-read page.
import {
  GIT_DIVERGENCE_MAX_COMMITS,
  GIT_GRAPH_REFS_MAX,
  gitBranchDivergenceRequestSchema,
  gitBranchDivergenceSchema,
  gitCommitGraphFilterSchema,
  gitGraphRefsRequestSchema,
  gitGraphRefsResultSchema,
  type GitBranchDivergence,
  type GitBranchDivergenceRequest,
  type GitCommitGraphFilter,
  type GitDivergenceCommit,
  type GitGraphRef,
  type GitGraphRefsRequest,
  type GitGraphRefsResult,
} from "@orvlet/shared";
import { gitLocalSuccess, gitLocalText, type GitLocalRepository } from "./gitLocalRepository.js";
import { readCurrentBranch } from "./gitOperationState.js";

type ResolveRepository = (workspacePath: string) => Promise<GitLocalRepository>;

async function readRefs(repository: GitLocalRepository): Promise<{ refs: Array<GitGraphRef & { fullName: string }>; truncated: boolean }> {
  const result = await repository.run(
    [
      "for-each-ref",
      `--count=${GIT_GRAPH_REFS_MAX * 2}`,
      "--sort=refname",
      "--format=%(refname)%00%(refname:short)%00%(objectname)%00%(*objectname)%00%(symref)%00%(objecttype)",
      "refs/heads",
      "refs/remotes",
      "refs/tags",
    ],
    1024 * 1024,
  );
  gitLocalSuccess(result, "listing branches and tags");
  const refs: Array<GitGraphRef & { fullName: string }> = [];
  for (const line of result.stdout.split("\n").filter(Boolean)) {
    const [fullName = "", name = "", objectName = "", peeled = "", symref = "", type = ""] = line.split("\0");
    if (symref) continue;
    const commitId = type === "tag" ? peeled : objectName;
    if (type !== "commit" && !(type === "tag" && peeled)) continue;
    const kind = fullName.startsWith("refs/heads/") ? "branch" : fullName.startsWith("refs/remotes/") ? "remote" : "tag";
    refs.push({ fullName, name, kind, commitId });
  }
  return { refs: refs.slice(0, GIT_GRAPH_REFS_MAX), truncated: refs.length > GIT_GRAPH_REFS_MAX };
}

/**
 * Revision and option arguments for a filtered `git log` of the graph. `refs` are resolved to full
 * ref names that exist right now; anything else is refused.
 */
export async function buildCommitGraphFilterArgs(
  repository: GitLocalRepository,
  input: GitCommitGraphFilter,
): Promise<{ revisions: string[] | null; options: string[]; paths: string[] }> {
  const filter = gitCommitGraphFilterSchema.parse(input);
  const options: string[] = [];
  if (filter.author || filter.message) options.push("--regexp-ignore-case", "--fixed-strings");
  if (filter.author) options.push(`--author=${filter.author}`);
  if (filter.message) options.push(`--grep=${filter.message}`);
  if (filter.since) options.push(`--since=${filter.since}T00:00:00`);
  if (filter.until) options.push(`--until=${filter.until}T23:59:59`);
  let revisions: string[] | null = null;
  if (filter.refs?.length) {
    const { refs } = await readRefs(repository);
    revisions = filter.refs.map((name) => {
      const match = refs.find((ref) => ref.name === name);
      if (!match) throw new Error(`Refresh the branch list; ${name} no longer exists.`);
      return match.fullName;
    });
  }
  const paths = filter.path ? [filter.path.replace(/\\/gu, "/")] : [];
  if (paths.length > 0) options.push("--full-history");
  return { revisions, options, paths };
}

function parseDivergenceLog(stdout: string): GitDivergenceCommit[] {
  return stdout
    .split("\x1e")
    .map((record) => record.replace(/^\n/u, ""))
    .filter(Boolean)
    .map((record) => {
      const [mark = "", commitId = "", authorName = "", at = "0", subject = ""] = record.split("\0");
      return {
        commitId,
        subject: gitLocalText(subject).slice(0, 1024),
        authorName: gitLocalText(authorName).slice(0, 256),
        authoredAtMs: Number(at) * 1000,
        equivalent: mark === "=",
      };
    });
}

export function createHistoryQueryService(options: { resolve: ResolveRepository }) {
  return {
    async getGraphRefs(input: GitGraphRefsRequest): Promise<GitGraphRefsResult> {
      const { workspacePath } = gitGraphRefsRequestSchema.parse(input);
      const repository = await options.resolve(workspacePath);
      const { refs, truncated } = await readRefs(repository);
      return gitGraphRefsResultSchema.parse({
        refs: refs.map(({ fullName: _fullName, ...ref }) => ref),
        currentBranch: await readCurrentBranch(repository.run),
        truncated,
      });
    },

    async getBranchDivergence(input: GitBranchDivergenceRequest): Promise<GitBranchDivergence> {
      const { workspacePath } = gitBranchDivergenceRequestSchema.parse(input);
      const repository = await options.resolve(workspacePath);
      const empty = {
        upstream: null,
        mergeBaseCommitId: null,
        aheadCount: 0,
        behindCount: 0,
        ahead: [],
        behind: [],
        aheadTruncated: false,
        behindTruncated: false,
      };
      const branch = await readCurrentBranch(repository.run);
      if (!branch) return gitBranchDivergenceSchema.parse({ status: "detached", branch: null, ...empty });
      const upstream = await repository.run(["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"]);
      if (upstream.exitCode !== 0) {
        if (upstream.timedOut || upstream.outputTruncated) gitLocalSuccess(upstream, "reading the upstream branch");
        return gitBranchDivergenceSchema.parse({ status: "no-upstream", branch, ...empty });
      }
      const counts = await repository.run(["rev-list", "--left-right", "--count", "HEAD...@{upstream}"]);
      gitLocalSuccess(counts, "counting commits ahead and behind");
      const [ahead = "0", behind = "0"] = counts.stdout.trim().split(/\s+/u);
      const base = await repository.run(["merge-base", "HEAD", "@{upstream}"]);
      const side = async (which: "--left-only" | "--right-only") => {
        const log = await repository.run(
          ["log", "--cherry-mark", which, "--no-color", `--max-count=${GIT_DIVERGENCE_MAX_COMMITS + 1}`,
            "--format=%m%x00%H%x00%an%x00%at%x00%s%x1e", "HEAD...@{upstream}"],
          1024 * 1024,
        );
        gitLocalSuccess(log, "listing diverged commits");
        return parseDivergenceLog(log.stdout);
      };
      const aheadCommits = await side("--left-only");
      const behindCommits = await side("--right-only");
      return gitBranchDivergenceSchema.parse({
        status: "ok",
        branch,
        upstream: gitLocalText(upstream.stdout.trim()),
        mergeBaseCommitId: base.exitCode === 0 ? base.stdout.trim() : null,
        aheadCount: Number(ahead),
        behindCount: Number(behind),
        ahead: aheadCommits.slice(0, GIT_DIVERGENCE_MAX_COMMITS),
        behind: behindCommits.slice(0, GIT_DIVERGENCE_MAX_COMMITS),
        aheadTruncated: aheadCommits.length > GIT_DIVERGENCE_MAX_COMMITS,
        behindTruncated: behindCommits.length > GIT_DIVERGENCE_MAX_COMMITS,
      });
    },
  };
}
export type HistoryQueryService = ReturnType<typeof createHistoryQueryService>;
