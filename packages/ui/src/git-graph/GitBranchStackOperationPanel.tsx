import { useState } from "react";
import type { GitBranchStackOperation, GitConflictState } from "@orvlet/shared";
import type { IGitService } from "@orvlet/services";
import { Button } from "@/components/ui/button.js";
import { GitPaneConflictView } from "@/GitPane/GitPaneConflictView.js";
import { useGitWorkbenchResource } from "./useGitWorkbenchResource.js";

const loadConflicts = (service: IGitService, workspacePath: string, workspaceIdentity?: string) =>
  service.getConflictState({
    workspacePath,
    ...(workspaceIdentity ? { workspaceIdentity } : {}),
  });

export function GitBranchStackOperationPanel({
  operation,
  workspaceIdentity,
  busy,
  onControl,
}: {
  operation: GitBranchStackOperation | null;
  workspaceIdentity?: string;
  busy: boolean;
  onControl: (action: "continue" | "abort") => void;
}) {
  const conflictPath = operation?.status === "conflicts" ? operation.currentWorktreePath : null;
  const conflicts = useGitWorkbenchResource<GitConflictState>(
    conflictPath ?? "",
    conflictPath ? loadConflicts : null,
    workspaceIdentity,
  );
  const [conflictRevision, setConflictRevision] = useState(0);
  const conflictFiles = conflicts.data?.files ?? [];
  const active = operation && !["completed", "aborted"].includes(operation.status);

  return (
    <>
      {operation ? (
        <div
          className="flex flex-col gap-2 rounded-lg border border-border bg-card p-3"
          data-testid="git-branch-stack-operation"
          data-status={operation.status}
        >
          <p className="font-medium">
            Restack {operation.status}
            {operation.currentBranch ? ` · ${operation.currentBranch}` : ""} · step{" "}
            {operation.stepIndex} of {operation.stepCount}
          </p>
          <p className="break-words text-foreground-subtle">{operation.message}</p>
          {operation.backups.length ? (
            <p className="break-words text-ui-caption text-foreground-subtle">
              Recovery refs: {operation.backups.map((backup) => backup.ref).join(", ")}
            </p>
          ) : null}
          {operation.cleanupWorktrees.length ? (
            <p className="break-words text-ui-caption text-warning">
              Temporary worktrees need inspection or cleanup:{" "}
              {operation.cleanupWorktrees.map((entry) => entry.path).join(", ")}
            </p>
          ) : null}
          {active ? (
            <div className="flex flex-wrap gap-2">
              {operation.status !== "recovery-required" ? (
                <Button
                  size="sm"
                  disabled={busy || (operation.status === "conflicts" && conflictFiles.length > 0)}
                  onClick={() => onControl("continue")}
                >
                  Continue
                </Button>
              ) : null}
              <Button
                size="sm"
                variant="outline"
                disabled={busy}
                onClick={() => onControl("abort")}
              >
                Abort restack
              </Button>
            </div>
          ) : null}
        </div>
      ) : null}
      {conflictPath && operation?.status === "conflicts" ? (
        <div
          className="flex flex-col gap-2 rounded-lg border border-warning/40 p-3"
          data-testid="git-branch-stack-conflicts"
        >
          <h3 className="font-medium">Resolve conflicts in {operation.currentBranch}</h3>
          {conflicts.error ? (
            <p role="alert" className="text-danger">
              {conflicts.error}
            </p>
          ) : null}
          {conflicts.loading && !conflicts.data ? (
            <p className="text-foreground-subtle">Loading conflicted files…</p>
          ) : null}
          {conflictFiles.map((file) => (
            <GitPaneConflictView
              key={`${file.path}:${conflictRevision}`}
              workspacePath={conflictPath}
              {...(workspaceIdentity ? { workspaceIdentity } : {})}
              path={file.path}
              displayName={file.path}
              revision={conflictRevision}
              codeFontSizePx={12}
              onChanged={() => {
                setConflictRevision((current) => current + 1);
                void conflicts.refresh();
              }}
            />
          ))}
          {!conflicts.loading && conflictFiles.length === 0 ? (
            <p className="text-ui-caption text-foreground-subtle">
              No unresolved conflict files remain. Continue the restack to let Git finish this
              branch.
            </p>
          ) : null}
        </div>
      ) : null}
    </>
  );
}
