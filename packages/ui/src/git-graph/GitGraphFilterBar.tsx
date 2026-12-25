import { useState } from "react";
import type { IGitService } from "@orvlet/services";
import { isGitCommitGraphFilterActive, type GitCommitGraphFilter, type GitGraphRefsResult } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Checkbox } from "@/components/ui/checkbox.js";
import { Input } from "@/components/ui/input.js";
import { useGitWorkbenchResource } from "./useGitWorkbenchResource.js";

const loadRefs = (gitService: IGitService, workspacePath: string, workspaceIdentity?: string) => gitService.getGraphRefs({ workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}) });

interface Draft {
  author: string;
  message: string;
  path: string;
  since: string;
  until: string;
  refs: string[];
}

const EMPTY: Draft = { author: "", message: "", path: "", since: "", until: "", refs: [] };

export function toGraphFilter(draft: Draft): GitCommitGraphFilter | undefined {
  const filter: GitCommitGraphFilter = {
    ...(draft.author.trim() ? { author: draft.author.trim() } : {}),
    ...(draft.message.trim() ? { message: draft.message.trim() } : {}),
    ...(draft.path.trim() ? { path: draft.path.trim() } : {}),
    ...(draft.since ? { since: draft.since } : {}),
    ...(draft.until ? { until: draft.until } : {}),
    ...(draft.refs.length ? { refs: draft.refs } : {}),
  };
  return isGitCommitGraphFilterActive(filter) ? filter : undefined;
}

/** Author, message, path, date and branch-solo filters for the commit graph (specs/git-graph-filter.md). */
export function GitGraphFilterBar({
  workspacePath,
  workspaceIdentity,
  active,
  onApply,
}: {
  workspacePath: string;
  workspaceIdentity?: string;
  active: boolean;
  onApply: (filter: GitCommitGraphFilter | undefined) => void;
}) {
  const refs = useGitWorkbenchResource<GitGraphRefsResult>(workspacePath, loadRefs, workspaceIdentity);
  const [draft, setDraft] = useState<Draft>(EMPTY);
  const [showBranches, setShowBranches] = useState(false);
  const set = (patch: Partial<Draft>) => setDraft((current) => ({ ...current, ...patch }));
  const toggleRef = (name: string, checked: boolean) =>
    set({ refs: checked ? [...draft.refs, name].slice(0, 20) : draft.refs.filter((ref) => ref !== name) });

  return (
    <form
      aria-label="Filter commits"
      className="flex flex-col gap-2 border-b border-border bg-surface/30 px-3 py-2"
      onSubmit={(event) => {
        event.preventDefault();
        onApply(toGraphFilter(draft));
      }}
    >
      <div className="flex flex-wrap items-center gap-2">
        <Input aria-label="Author" placeholder="Author" className="h-7 w-32" value={draft.author} maxLength={200} onChange={(event) => set({ author: event.target.value })} />
        <Input aria-label="Message" placeholder="Message" className="h-7 w-40" value={draft.message} maxLength={200} onChange={(event) => set({ message: event.target.value })} />
        <Input aria-label="Path" placeholder="Path, e.g. src/app" className="h-7 w-40" value={draft.path} maxLength={400} onChange={(event) => set({ path: event.target.value })} />
        <Input aria-label="Since" type="date" className="h-7 w-36" value={draft.since} onChange={(event) => set({ since: event.target.value })} />
        <Input aria-label="Until" type="date" className="h-7 w-36" value={draft.until} onChange={(event) => set({ until: event.target.value })} />
        <Button type="button" size="sm" variant={draft.refs.length ? "secondary" : "outline"} aria-expanded={showBranches} onClick={() => setShowBranches((open) => !open)}>
          {draft.refs.length ? `Solo: ${draft.refs.length} branch${draft.refs.length === 1 ? "" : "es"}` : "Solo branches"}
        </Button>
        <Button type="submit" size="sm">Apply filters</Button>
        {active ? (
          <Button type="button" size="sm" variant="ghost" onClick={() => { setDraft(EMPTY); onApply(undefined); }}>
            Clear filters
          </Button>
        ) : null}
        {active ? <span className="text-ui-caption text-brand" data-testid="git-graph-filtered">Filtered</span> : null}
      </div>
      {showBranches ? (
        <div className="max-h-40 overflow-auto rounded-md border border-border bg-background p-2" aria-label="Branches to solo">
          {refs.error ? <p role="alert" className="text-danger">{refs.error}</p> : null}
          {refs.data?.refs.filter((ref) => ref.kind !== "tag").map((ref) => (
            <label key={`${ref.kind}:${ref.name}`} className="flex items-center gap-2 py-0.5">
              <Checkbox aria-label={`Solo ${ref.name}`} checked={draft.refs.includes(ref.name)} onCheckedChange={(checked) => toggleRef(ref.name, checked === true)} />
              <span className="font-mono text-ui-caption">{ref.name}</span>
              {ref.name === refs.data?.currentBranch ? <span className="text-ui-caption text-foreground-subtle">current</span> : null}
            </label>
          ))}
          {refs.data?.truncated ? <p className="text-ui-caption text-warning">Only the first 500 refs are listed.</p> : null}
        </div>
      ) : null}
    </form>
  );
}
