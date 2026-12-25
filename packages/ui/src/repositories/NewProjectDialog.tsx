/**
 * New project… (row 3038, specs/project-create-and-publish.md): a named folder in Orvlet's data folder with a
 * README, an icon and a first commit, opened as a project (a new task is ready in it). Optionally also creates a
 * private hosted repository; that is a write on the person's own account and is shown and confirmed here.
 */
import { useState } from "react";
import { newProjectSlug, validateNewProjectName } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Checkbox } from "@/components/ui/checkbox.js";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog.js";
import { Input } from "@/components/ui/input.js";
import { toast } from "@/components/ui/toast.js";
import { useBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { getErrorMessage } from "@/lib/errorMessage.js";
import { requestOpenWorkspacePath } from "@/lib/workspaceOpenRequests.js";

export function NewProjectDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const { gitService } = useBaseWorkspaceServices();
  const [name, setName] = useState("");
  const [publish, setPublish] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const problem = name.trim() ? validateNewProjectName(name) : null;

  const create = async () => {
    setBusy(true);
    setError("");
    try {
      const created = await gitService.createProjectFromNothing({ name: name.trim(), ...(publish ? { publish: { confirmed: true as const } } : {}) });
      requestOpenWorkspacePath(created.path);
      toast(created.published ? `Created ${created.path} and ${created.published.url}` : `Created ${created.path}`);
      onOpenChange(false);
    } catch (caught) {
      setError(getErrorMessage(caught));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(next) => !busy && onOpenChange(next)}>
      <DialogContent data-testid="new-project-dialog" className="max-w-lg min-w-0 overflow-hidden">
        <DialogHeader>
          <DialogTitle>New project</DialogTitle>
          <DialogDescription>
            Creates a folder in Orvlet&apos;s projects folder with a README, an icon and a first commit, then opens it with a new task.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-4">
          <label className="block space-y-1.5">
            <span className="text-ui-sm font-medium text-foreground">Project name</span>
            <Input value={name} autoFocus disabled={busy} spellCheck={false} data-testid="new-project-name" onChange={(event) => setName(event.target.value)} />
          </label>
          {name.trim() && !problem ? <p className="truncate text-ui-xs text-foreground-subtle">Folder: {newProjectSlug(name)}</p> : null}
          <label className="flex items-start gap-2 text-ui-sm">
            <Checkbox checked={publish} disabled={busy} data-testid="new-project-publish" onCheckedChange={(checked) => setPublish(checked === true)} />
            <span>
              Also create a <strong>private</strong> repository named {name.trim() ? newProjectSlug(name) : "…"} on your GitHub account and push the first commit.
              <span className="block text-foreground-subtle" data-testid="new-project-publish-note">
                This writes to your hosting account with your own GitHub CLI sign-in. Nothing is created there unless this box is checked.
              </span>
            </span>
          </label>
          {problem || error ? (
            <p role="alert" className="text-ui-sm text-destructive" data-testid="new-project-hint">
              {error || problem}
            </p>
          ) : null}
        </div>
        <DialogFooter>
          <Button type="button" variant="ghost" disabled={busy} onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button type="button" disabled={busy || !name.trim() || problem !== null} data-testid="new-project-create" onClick={() => void create()}>
            {busy ? "Creating…" : "Create project"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
