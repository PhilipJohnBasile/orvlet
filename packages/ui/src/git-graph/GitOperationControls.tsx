import { useEffect } from "react";
import type { IGitService } from "@orvlet/services";
import type { GitConflictState } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { useConfirmDialog } from "@/hooks/useConfirmDialog.js";
import { useGitWorkbenchResource } from "./useGitWorkbenchResource.js";

const loadConflictState = (gitService: IGitService, workspacePath: string, workspaceIdentity?: string) => gitService.getConflictState({ workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}) });

/**
 * Continue / Skip / Abort for a cherry-pick in progress (specs/git-conflict-preview.md, "Operation
 * controls"). Shown only while Git reports that operation; `revision` reloads it after a start.
 */
export function GitOperationControls({ workspacePath, workspaceIdentity, operation, revision }: { workspacePath: string; workspaceIdentity?: string; operation: "cherry-pick"; revision: number }) {
  const state = useGitWorkbenchResource<GitConflictState>(workspacePath, loadConflictState, workspaceIdentity);
  const confirm = useConfirmDialog();
  const { refresh } = state;
  useEffect(() => {
    if (revision > 0) void refresh();
  }, [refresh, revision]);
  if (state.data?.operation !== operation && !state.notice) return null;
  const conflicted = state.data?.files.length ?? 0;
  const control = async (action: "continue" | "skip" | "abort") => {
    if (action !== "continue") {
      const confirmed = await confirm({
        title: action === "abort" ? `Abort the ${operation}?` : "Skip this commit?",
        description: action === "abort" ? "Git returns the branch to where it was before the cherry-pick." : "The current commit is not applied.",
        confirmLabel: action === "abort" ? "Abort" : "Skip",
        confirmVariant: "destructive",
        testId: `git-operation-${action}-confirm`,
      });
      if (!confirmed) return;
    }
    await state.run((gitService) => gitService.controlGitOperation({ workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}), operation, action, confirmed: true }), (result) => result.message);
  };
  return (
    <div className="flex flex-col gap-2 rounded-lg border border-border bg-card p-3" data-testid="git-operation-controls">
      {state.data?.operation === operation ? (
        <>
          <p className="font-medium">A {operation} is in progress{conflicted ? ` with ${conflicted} conflicted file${conflicted === 1 ? "" : "s"}` : ""}.</p>
          <p className="text-ui-caption text-foreground-subtle">Resolve conflicts in the Git pane's conflict view and mark them resolved, then Continue.</p>
          <div className="flex gap-2">
            <Button size="sm" disabled={state.busy || conflicted > 0} onClick={() => void control("continue")}>Continue</Button>
            <Button size="sm" variant="outline" disabled={state.busy} onClick={() => void control("skip")}>Skip commit</Button>
            <Button size="sm" variant="outline" disabled={state.busy} onClick={() => void control("abort")}>Abort</Button>
          </div>
        </>
      ) : null}
      {state.notice ? <p role="status" className="text-success">{state.notice}</p> : null}
      {state.error ? <p role="alert" className="text-danger">{state.error}</p> : null}
    </div>
  );
}
