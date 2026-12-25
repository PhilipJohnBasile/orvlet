// Task menu → Walkthrough… (specs/task-walkthrough.md, "On demand"): the whole task or its last
// turn, read from the Host that owns the task's workspace.
import { useState } from "react";
import type { TaskWalkthroughScope } from "@orvlet/shared";
import { cn } from "@/components/lib/utils.js";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog.js";
import { useWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import type { EvidenceWorkspaceTarget } from "@/attempts/evidenceRequests.js";
import { TaskWalkthroughView } from "@/walkthrough/TaskWalkthroughView.js";
import { useTaskWalkthrough, WalkthroughActions } from "@/walkthrough/useTaskWalkthrough.js";
import { walkthroughSummary } from "@/walkthrough/walkthroughText.js";

const SCOPES: Array<{ scope: TaskWalkthroughScope; label: string }> = [
  { scope: "task", label: "Whole task" },
  { scope: "last-turn", label: "Last turn" },
];

export function TaskWalkthroughDialog({
  taskId,
  title,
  target,
  onClose,
}: {
  taskId: string;
  title?: string;
  target: EvidenceWorkspaceTarget;
  onClose: () => void;
}) {
  const services = useWorkspaceServices(target.workspacePath, target.remoteSessionId ?? null, target.workspaceIdentity ?? null);
  const [scope, setScope] = useState<TaskWalkthroughScope>("task");
  const { walkthrough, error, loading, refresh } = useTaskWalkthrough(
    services.walkthroughService,
    { taskId, workspacePath: target.workspacePath, ...(target.workspaceIdentity ? { workspaceIdentity: target.workspaceIdentity } : {}) },
    scope,
  );
  return (
    <Dialog open onOpenChange={(open) => (open ? undefined : onClose())}>
      <DialogContent className="max-h-[85vh] gap-3 overflow-y-auto sm:max-w-2xl" data-testid="task-walkthrough-dialog">
        <DialogHeader>
          <DialogTitle>Walkthrough{title ? `: ${title}` : ""}</DialogTitle>
          <DialogDescription>
            {walkthrough ? walkthroughSummary(walkthrough) : "Built from the task's recorded tool events. No model is involved."}
          </DialogDescription>
        </DialogHeader>
        <div role="radiogroup" aria-label="Scope" className="flex gap-1">
          {SCOPES.map((entry) => (
            <button
              key={entry.scope}
              type="button"
              role="radio"
              aria-checked={scope === entry.scope}
              onClick={() => setScope(entry.scope)}
              className={cn(
                "h-7 rounded-lg px-2 text-ui-sm text-foreground-subtle hover:bg-hover hover:text-foreground",
                scope === entry.scope && "bg-selected text-foreground",
              )}
            >
              {entry.label}
            </button>
          ))}
        </div>
        {error ? <p className="text-ui-sm text-destructive">Walkthrough unavailable: {error}</p> : null}
        {walkthrough ? <TaskWalkthroughView walkthrough={walkthrough} workspacePath={target.workspacePath} /> : null}
        {!walkthrough && !error ? <p className="text-ui-sm text-foreground-subtle">Reading recorded events…</p> : null}
        <WalkthroughActions
          walkthrough={walkthrough}
          title={title?.trim() || "Task"}
          workspacePath={target.workspacePath}
          loading={loading}
          onRefresh={refresh}
        />
      </DialogContent>
    </Dialog>
  );
}
