// Choose a parent task in another local folder (row 2566, specs/nested-sessions-hierarchy.md, "Nesting across folders").
import { useEffect, useState } from "react";
import type { OrvletTaskMeta } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog.js";
import { toast } from "@/components/ui/toast.js";
import { useBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";
import { useNestInFolderStore } from "@/sidebar-tasks/nestInFolderStore.js";
import { setTaskTargetTree } from "@/sidebar-tasks/taskMutations.js";
import { projectIdentityOf } from "@/sidebar-tasks/taskArrangement.js";

export interface NestFolderChoice {
  workspacePath: string;
  workspaceIdentity?: string | undefined;
  label: string;
}

export function NestInFolderDialog({ folders }: { folders: readonly NestFolderChoice[] }) {
  const { intl } = useOrvletIntl();
  const baseServices = useBaseWorkspaceServices();
  const task = useNestInFolderStore((state) => state.task);
  const close = useNestInFolderStore((state) => state.close);
  const [folder, setFolder] = useState<NestFolderChoice | null>(null);
  const [candidates, setCandidates] = useState<OrvletTaskMeta[]>([]);
  const own = task ? projectIdentityOf(task) : "";
  const others = folders.filter((entry) => !entry.workspaceIdentity?.trim() && projectIdentityOf(entry) !== own);

  useEffect(() => {
    setFolder(null);
    setCandidates([]);
  }, [task]);
  useEffect(() => {
    if (!folder) return;
    let cancelled = false;
    void baseServices.orvletTaskService
      .listTasks({ workspacePath: folder.workspacePath })
      .then((tasks) => {
        if (!cancelled) setCandidates(tasks.slice(0, 200));
      })
      .catch((error: unknown) => logger.warn("[nest-in-folder] could not list tasks", { error: error instanceof Error ? error.message : String(error) }));
    return () => {
      cancelled = true;
    };
  }, [baseServices, folder]);

  const nest = (parent: OrvletTaskMeta) => {
    if (!task) return;
    void setTaskTargetTree(
      { task },
      [{ taskId: task.taskId, parentTaskId: parent.taskId, siblingOrder: 0, parentWorkspace: { workspacePath: parent.workspacePath } }],
      baseServices,
      new Map([[task.taskId, task]]),
    ).then(
      () => close(),
      (error: unknown) => toast(error instanceof Error ? error.message : intl.formatMessage({ id: "taskNesting.failed" })),
    );
  };

  return (
    <Dialog open={task !== null} onOpenChange={(open) => !open && close()}>
      <DialogContent data-testid="nest-in-folder-dialog">
        <DialogHeader>
          <DialogTitle>{intl.formatMessage({ id: "taskNesting.dialogTitle" })}</DialogTitle>
          <DialogDescription>{intl.formatMessage({ id: "taskNesting.dialogDescription" })}</DialogDescription>
        </DialogHeader>
        {others.length === 0 ? (
          <p className="text-ui-base text-foreground-subtle">{intl.formatMessage({ id: "taskNesting.noFolders" })}</p>
        ) : (
          <div className="space-y-2">
            <span className="block text-ui-base text-foreground-subtle">{intl.formatMessage({ id: "taskNesting.folder" })}</span>
            <div className="flex flex-wrap gap-1">
              {others.map((entry) => (
                <Button key={projectIdentityOf(entry)} size="sm" variant={folder && projectIdentityOf(folder) === projectIdentityOf(entry) ? "secondary" : "outline"} title={entry.workspacePath} data-testid="nest-folder-choice" onClick={() => setFolder(entry)}>
                  {entry.label}
                </Button>
              ))}
            </div>
            {folder ? (
              <ul className="max-h-64 space-y-0.5 overflow-auto" data-testid="nest-parent-list">
                {candidates.length === 0 ? <li className="text-ui-base text-foreground-subtle">{intl.formatMessage({ id: "taskNesting.noTasks" })}</li> : null}
                {candidates.map((entry) => (
                  <li key={entry.taskId}>
                    <button type="button" className="w-full truncate rounded px-2 py-1 text-left text-ui-base hover:bg-accent" data-testid="nest-parent-choice" onClick={() => nest(entry)}>
                      {entry.title || entry.taskId}
                    </button>
                  </li>
                ))}
              </ul>
            ) : null}
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
