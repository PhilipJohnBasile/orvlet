import type { TaskFolderLayoutCommandView } from "@orvlet/shared/task-folder-view";
import { Button } from "@/components/ui/button.js";
import { useConfirmDialog } from "@/hooks/useConfirmDialog.js";
import type { TaskFoldersState } from "@/hooks/useTaskFolders.js";

const commandText = (command: TaskFolderLayoutCommandView) => [command.executable, ...command.args].map((part) => JSON.stringify(part)).join(" ");

/**
 * The project's custom worktree layout (specs/multi-folder-projects.md, "Configuring and approving a
 * custom worktreeLayout"): the exact commands, whether this Host approved them, Approve… and Revoke.
 */
export function GitPaneTaskFolderLayout({ state, target }: {
  state: TaskFoldersState;
  target: { workspacePath: string; workspaceIdentity?: string };
}) {
  const requestConfirmation = useConfirmDialog();
  const layout = state.view?.layout;
  if (!layout) return null;
  const busy = state.pending !== null;
  if ("error" in layout) {
    return (
      <section aria-label="Custom worktree layout" className="space-y-1 border-t border-border pt-3" data-testid="task-folder-layout">
        <h3 className="font-medium text-ui-base">Custom worktree layout</h3>
        <p className="break-words text-ui-sm text-destructive" data-testid="task-folder-layout-error">{layout.error}</p>
      </section>
    );
  }
  const commands = [`Create: ${commandText(layout.create)}`, ...(layout.remove ? [`Remove: ${commandText(layout.remove)}`] : [])];
  const approve = async () => {
    const confirmed = await requestConfirmation({
      title: "Approve custom worktree layout?",
      description: `The project file ${layout.file} requests these commands when you create or remove a task folder. Approve only scripts you trust.\n${commands.join("\n")}`,
      confirmLabel: "Approve layout",
    });
    if (!confirmed) return;
    await state.run("approve-layout", (service) => service.approveTaskFolderLayout({ ...target, commandHash: layout.commandHash, confirm: true }));
  };
  return (
    <section aria-label="Custom worktree layout" className="space-y-2 border-t border-border pt-3" data-testid="task-folder-layout" data-approved={layout.approved ? "true" : "false"}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-medium text-ui-base">Custom worktree layout</h3>
        {layout.approved ? (
          <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => void state.run("revoke-layout", (service) => service.revokeTaskFolderLayout(target))}>Revoke</Button>
        ) : target.workspaceIdentity ? (
          <span className="text-ui-sm text-foreground-subtle">Approve on the project host.</span>
        ) : (
          <Button type="button" size="sm" disabled={busy} onClick={() => void approve()} data-testid="task-folder-layout-approve">Approve…</Button>
        )}
      </div>
      <p className="text-ui-sm text-foreground-subtle" data-testid="task-folder-layout-status">
        {layout.approved ? "Approved on this computer. It runs after a task folder is created." : "Not approved. It does not run until you approve these exact commands."}
      </p>
      <ul className="space-y-1">
        {commands.map((line) => <li key={line} className="break-all font-mono text-ui-sm">{line}</li>)}
      </ul>
      {state.layoutNotice && <p className="text-ui-sm" role="status" data-testid="task-folder-layout-notice">{state.layoutNotice}</p>}
    </section>
  );
}
