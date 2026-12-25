import type { IGitService } from "@orvlet/services";
import type { GitBranchDivergence, GitDivergenceCommit } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { useGitWorkbenchResource } from "./useGitWorkbenchResource.js";

const loadDivergence = (gitService: IGitService, workspacePath: string, workspaceIdentity?: string) => gitService.getBranchDivergence({ workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}) });

function CommitColumn({ title, commits, truncated, side }: { title: string; commits: GitDivergenceCommit[]; truncated: boolean; side: "ahead" | "behind" }) {
  return (
    <div className="flex min-w-0 flex-1 flex-col gap-1">
      <h3 className="font-medium">{title}</h3>
      {commits.length === 0 ? <p className="text-foreground-subtle">None</p> : null}
      <ol aria-label={title} className="flex flex-col">
        {commits.map((commit) => (
          <li key={commit.commitId} data-divergence-side={side} className="flex items-start gap-2 border-l-2 border-git-added py-1 pl-2 data-[divergence-side=behind]:border-git-modified">
            <span className="font-mono text-ui-caption text-foreground-subtle">{commit.commitId.slice(0, 7)}</span>
            <span className="min-w-0 flex-1">
              <span className="block truncate">{commit.subject}</span>
              <span className="block text-ui-caption text-foreground-subtle">
                {commit.authorName} · {new Date(commit.authoredAtMs).toLocaleDateString()}
                {commit.equivalent ? " · same change on the other side" : ""}
              </span>
            </span>
          </li>
        ))}
      </ol>
      {truncated ? <p className="text-ui-caption text-warning">Only the latest 100 are shown.</p> : null}
    </div>
  );
}

/** Local branch vs upstream divergence (specs/git-graph-filter.md, "Upstream divergence"). */
export function GitDivergencePane({ workspacePath, workspaceIdentity }: { workspacePath: string; workspaceIdentity?: string }) {
  const divergence = useGitWorkbenchResource<GitBranchDivergence>(workspacePath, loadDivergence, workspaceIdentity);
  const data = divergence.data;
  return (
    <section aria-label="Upstream divergence" className="flex min-h-0 flex-1 flex-col gap-3 overflow-auto bg-background p-4 text-ui-base text-foreground">
      <div className="flex items-center justify-between gap-3">
        <h2 className="text-ui-lg font-medium">Divergence from upstream</h2>
        <Button variant="outline" size="sm" disabled={divergence.loading} onClick={() => void divergence.refresh()}>
          Refresh
        </Button>
      </div>
      {divergence.loading ? <p role="status">Comparing with the upstream…</p> : null}
      {divergence.error ? <p role="alert" className="break-words text-danger">{divergence.error}</p> : null}
      {data?.status === "detached" ? <p>HEAD is detached; there is no branch to compare.</p> : null}
      {data?.status === "no-upstream" ? <p>{data.branch} has no upstream branch. Push it with an upstream to compare.</p> : null}
      {data?.status === "ok" ? (
        <>
          <p data-testid="git-divergence-summary">
            <strong>{data.branch}</strong> is {data.aheadCount} ahead and {data.behindCount} behind <strong>{data.upstream}</strong>
            {data.mergeBaseCommitId ? `, since ${data.mergeBaseCommitId.slice(0, 7)}` : ""}.
          </p>
          <p className="text-ui-caption text-foreground-subtle">Counts use the last fetched state of {data.upstream}; nothing is fetched here.</p>
          <div className="flex gap-4">
            <CommitColumn title={`Only on ${data.branch} (ahead)`} commits={data.ahead} truncated={data.aheadTruncated} side="ahead" />
            <CommitColumn title={`Only on ${data.upstream} (behind)`} commits={data.behind} truncated={data.behindTruncated} side="behind" />
          </div>
          {data.mergeBaseCommitId ? (
            <p className="border-t border-border pt-2 text-ui-caption text-foreground-subtle">Both sides start from merge base {data.mergeBaseCommitId.slice(0, 12)}.</p>
          ) : null}
        </>
      ) : null}
    </section>
  );
}
