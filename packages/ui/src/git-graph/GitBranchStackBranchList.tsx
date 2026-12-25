// One row per local branch in the Branch stacks view (specs/git-branch-stacks.md, "Stack graph"):
// the explicit parent chooser and the read-only "Parent moved" marker.
import type { GitBranchStackState } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { SELECT_EMPTY_VALUE, Select, SelectContent, SelectItem, SelectTrigger, SelectValue, fromSelectValue, toSelectValue } from "@/components/ui/select.js";

/**
 * The saved base is the parent head this child was last based on. A different current parent head
 * means the parent moved and the child's descendants need a restack. Read-only presentation.
 */
function parentMoved(
  branches: GitBranchStackState["branches"],
  branch: GitBranchStackState["branches"][number],
): boolean {
  if (!branch.parentBranch || !branch.baseCommitId) return false;
  const parent = branches.find((entry) => entry.branch === branch.parentBranch);
  return Boolean(parent && parent.headCommitId !== branch.baseCommitId);
}

export function GitBranchStackBranchList({
  branches,
  busy,
  active,
  onSetParent,
}: {
  branches: GitBranchStackState["branches"];
  busy: boolean;
  active: boolean;
  onSetParent: (branch: GitBranchStackState["branches"][number], parent: string) => void;
}) {
  return (
    <div className="flex flex-col gap-2" aria-label="Local branch parents">
      {branches.map((branch) => (
        <div
          key={branch.branch}
          className="grid min-w-0 gap-2 rounded-lg border border-border bg-card p-3 sm:grid-cols-[minmax(8rem,1fr)_minmax(8rem,1fr)_auto] sm:items-center"
          data-branch-stack={branch.branch}
        >
          <div className="min-w-0">
            <p className="truncate font-medium">{branch.branch}</p>
            <p className="font-mono text-ui-caption text-foreground-subtle">
              {branch.headCommitId.slice(0, 12)}
            </p>
          </div>
          <label className="flex min-w-0 flex-col gap-1 text-ui-caption text-foreground-subtle">
            Parent branch
            <Select disabled={busy || active} value={toSelectValue(branch.parentBranch ?? "")} onValueChange={(raw) => { const nextValue = fromSelectValue(raw); return onSetParent(branch, nextValue); }}>
<SelectTrigger size="default" className="h-7 min-w-0" aria-label={`Parent branch for ${branch.branch}`}>
<SelectValue />
</SelectTrigger>
<SelectContent>
              <SelectItem value={SELECT_EMPTY_VALUE}>No parent</SelectItem>
              {branches
                .filter((candidate) => candidate.branch !== branch.branch)
                .map((candidate) => (
                  <SelectItem value={candidate.branch} key={candidate.branch}>
                    {candidate.branch}
                  </SelectItem>
                ))}
            </SelectContent>
</Select>
          </label>
          <p className="text-ui-caption text-foreground-subtle">
            {parentMoved(branches, branch) ? (
              <span className="block text-warning" data-stack-parent-moved={branch.branch}>
                Parent moved. Restack to update.
              </span>
            ) : null}
            {branch.worktreePath
              ? branch.dirty === null
                ? "Worktree status unknown"
                : branch.dirty
                  ? "Has uncommitted changes"
                  : "Clean worktree"
              : "No worktree"}
          </p>
        </div>
      ))}
    </div>
  );
}

/** A saved parent link whose branch disappeared: shown with an explicit removal, never repaired. */
export function GitBranchStackStaleLinks({
  links,
  busy,
  active,
  onRemove,
}: {
  links: GitBranchStackState["staleLinks"];
  busy: boolean;
  active: boolean;
  onRemove: (branch: string) => void;
}) {
  return (
    <>
      {links.map((link) => (
        <div
          key={link.branch}
          className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-warning/40 p-3"
          data-stale-stack-link={link.branch}
        >
          <p className="text-foreground-subtle">
            Saved parent link for missing branch{" "}
            <span className="font-medium text-foreground">{link.branch}</span>.
          </p>
          <Button size="sm" variant="outline" disabled={busy || active} onClick={() => onRemove(link.branch)}>
            Remove link
          </Button>
        </div>
      ))}
    </>
  );
}
