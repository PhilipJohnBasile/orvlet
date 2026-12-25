// Git pane → "Update from base" (specs/worktrees.md, "Update from base"): fetch the base branch and
// merge or rebase it into this checkout's branch. The Host does the work; nothing is pushed.
import { useCallback, useEffect, useState } from "react";
import type { GitBaseSyncMode, GitBaseSyncState, GitSyncWithBaseResult } from "@orvlet/shared";
import { LoaderIcon } from "lucide-react";
import { cn } from "@/components/lib/utils.js";
import { Button } from "@/components/ui/button.js";
import { Checkbox } from "@/components/ui/checkbox.js";
import { Input } from "@/components/ui/input.js";
import { Label } from "@/components/ui/label.js";
import { toast } from "@/components/ui/toast.js";
import { useWorkspaceTaskRunning } from "@/git-action-menu/useWorkspaceTaskRunning.js";
import { useServices } from "@/hooks/useServices.js";
import { getErrorMessage } from "@/lib/errorMessage.js";

const MODES: ReadonlyArray<readonly [GitBaseSyncMode, string, string]> = [
  ["merge", "Merge", "Adds a merge commit; your commits keep their history."],
  ["rebase", "Rebase", "Replays your commits on top of the base for a linear history."],
];

export function GitPaneBaseSync({
  workspacePath,
  workspaceIdentity,
  onRepositoryChanged,
  onShowConflicts,
}: {
  workspacePath: string;
  workspaceIdentity?: string;
  onRepositoryChanged: () => void;
  /** Shows the conflicted files in the pane's change list. */
  onShowConflicts: () => void;
}) {
  const { gitService } = useServices();
  const taskRunning = useWorkspaceTaskRunning(workspacePath, workspaceIdentity);
  const [state, setState] = useState<GitBaseSyncState | null>(null);
  const [baseRef, setBaseRef] = useState("");
  const [mode, setMode] = useState<GitBaseSyncMode>("merge");
  const [fetchFirst, setFetchFirst] = useState(true);
  const [pending, setPending] = useState(false);
  const [result, setResult] = useState<GitSyncWithBaseResult | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const next = await gitService.getBaseSyncState({ workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}) });
      setState(next);
      setBaseRef((current) => current || next.suggestedBaseRef || "");
    } catch (loadError) {
      setError(getErrorMessage(loadError));
    }
  }, [gitService, workspaceIdentity, workspacePath]);

  useEffect(() => {
    setState(null);
    setBaseRef("");
    setResult(null);
    setError(null);
    void load();
  }, [load]);

  const sync = async () => {
    setPending(true);
    setError(null);
    try {
      const next = await gitService.syncWithBase({ workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}), baseRef, mode, fetch: fetchFirst });
      setResult(next);
      if (next.status === "updated") toast(next.message);
      if (next.status === "updated" || next.status === "conflict" || next.fetched) onRepositoryChanged();
      await load();
    } catch (syncError) {
      setError(getErrorMessage(syncError));
    } finally {
      setPending(false);
    }
  };

  const abort = async () => {
    setPending(true);
    try {
      const aborted = await gitService.abortBaseSync({ workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}) });
      toast(aborted.message);
      setResult(null);
      onRepositoryChanged();
      await load();
    } catch (abortError) {
      setError(getErrorMessage(abortError));
    } finally {
      setPending(false);
    }
  };

  const inProgress = state?.operationInProgress ?? null;
  const conflictedPaths = result?.conflictedPaths.length ? result.conflictedPaths : (state?.conflictedPaths ?? []);
  const blockedReason = taskRunning
    ? "A task in this project is running. Update from base when it has finished."
    : state && !state.branch && !inProgress
      ? "HEAD is detached. Switch to a branch first."
      : null;

  return (
    <div className="flex flex-col gap-3 rounded-md border border-border p-3 text-ui-base" data-testid="git-base-sync">
      <p className="text-foreground-subtle">
        Brings the latest commits of the base branch into{" "}
        {state?.branch ? <code>{state.branch}</code> : "this branch"}. Nothing is pushed.
      </p>

      {inProgress === "merge" || inProgress === "rebase" ? (
        <div className="flex flex-col gap-2" data-testid="git-base-sync-in-progress">
          <p className="text-warning">
            A {inProgress} is in progress
            {conflictedPaths.length > 0 ? ` with conflicts in ${conflictedPaths.length} ${conflictedPaths.length === 1 ? "file" : "files"}` : ""}.
            Resolve the files, then continue it in a terminal, or abort.
          </p>
          {conflictedPaths.length > 0 ? (
            <ul
              className="max-h-40 overflow-auto rounded-md border border-border px-2 py-1 font-mono text-ui-sm"
              data-testid="git-base-sync-conflicts"
            >
              {conflictedPaths.map((path) => (
                <li key={path}>{path}</li>
              ))}
            </ul>
          ) : null}
          <div className="flex flex-wrap gap-2">
            <Button type="button" size="sm" variant="outline" onClick={onShowConflicts}>
              Show conflicted files
            </Button>
            <Button type="button" size="sm" variant="outline" disabled={pending} onClick={() => void abort()}>
              {pending ? <LoaderIcon className="animate-spin" /> : null}
              Abort {inProgress}
            </Button>
          </div>
        </div>
      ) : (
        <>
          <div className="flex flex-col gap-1">
            <Label htmlFor="git-base-sync-ref">Base branch</Label>
            <Input
              id="git-base-sync-ref"
              list="git-base-sync-candidates"
              value={baseRef}
              placeholder="origin/main"
              onChange={(event) => setBaseRef(event.target.value)}
              data-testid="git-base-sync-ref"
            />
            <datalist id="git-base-sync-candidates">
              {(state?.candidates ?? []).map((candidate) => (
                <option key={candidate} value={candidate} />
              ))}
            </datalist>
          </div>
          <div className="flex flex-col gap-2" role="radiogroup" aria-label="Update mode">
            {MODES.map(([value, label, hint]) => (
              <label key={value} className="flex items-start gap-2">
                <input
                  type="radio"
                  name="git-base-sync-mode"
                  className="mt-1"
                  checked={mode === value}
                  onChange={() => setMode(value)}
                />
                <span>
                  {label}
                  <span className="block text-foreground-subtle">{hint}</span>
                </span>
              </label>
            ))}
          </div>
          <div className="flex items-center gap-2">
            <Checkbox
              id="git-base-sync-fetch"
              checked={fetchFirst}
              onCheckedChange={(checked) => setFetchFirst(checked === true)}
            />
            <Label htmlFor="git-base-sync-fetch">Fetch the base from its remote first</Label>
          </div>
          {blockedReason ? <p className="text-foreground-subtle">{blockedReason}</p> : null}
          <div>
            <Button
              type="button"
              size="sm"
              disabled={pending || !baseRef.trim() || blockedReason !== null}
              onClick={() => void sync()}
              data-testid="git-base-sync-run"
            >
              {pending ? <LoaderIcon className="animate-spin" /> : null}
              Update from base
            </Button>
          </div>
        </>
      )}

      {result && result.status !== "conflict" ? (
        <div className="flex flex-col gap-1" data-testid="git-base-sync-result">
          <p className={cn(result.status === "refused" ? "text-warning" : "text-foreground")}>{result.message}</p>
          {result.detail && result.status === "refused" ? (
            <pre className="max-h-32 overflow-auto whitespace-pre-wrap rounded-md bg-input px-2 py-1 text-ui-sm text-foreground-subtle">
              {result.detail}
            </pre>
          ) : null}
        </div>
      ) : null}
      {error ? <p className="text-destructive">{error}</p> : null}
    </div>
  );
}
