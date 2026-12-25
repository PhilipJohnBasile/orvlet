/**
 * Publish repository… (row 3038, specs/project-create-and-publish.md): for a local repository without a remote,
 * creates a private repository on the person's own hosting account, adds it as origin and pushes. With no commits
 * the hosted repository is created and added first and nothing is pushed.
 */
import { useState } from "react";
import { newProjectSlug, type GitPublishRepositoryResult } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Checkbox } from "@/components/ui/checkbox.js";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog.js";
import { Input } from "@/components/ui/input.js";
import { useServices } from "@/hooks/useServices.js";
import { getErrorMessage } from "@/lib/errorMessage.js";
import type { ProjectAuthoringTarget } from "@/project-authoring/projectAuthoringRequests.js";

export function PublishRepositoryDialog({ target, onClose, onPublished }: { target: ProjectAuthoringTarget; onClose: () => void; onPublished?: () => void }) {
  const { gitService } = useServices();
  const folder = target.workspacePath.split("/").filter(Boolean).pop() ?? "project";
  const [name, setName] = useState(newProjectSlug(folder));
  const [description, setDescription] = useState("");
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [result, setResult] = useState<GitPublishRepositoryResult | null>(null);

  const publish = async () => {
    setBusy(true);
    setError("");
    try {
      setResult(await gitService.publishRepository({ workspacePath: target.workspacePath, ...(target.workspaceIdentity ? { workspaceIdentity: target.workspaceIdentity } : {}), name: name.trim(), ...(description.trim() ? { description: description.trim() } : {}), confirmed: true }));
      onPublished?.();
    } catch (caught) {
      setError(getErrorMessage(caught));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open onOpenChange={(open) => !open && !busy && onClose()}>
      <DialogContent data-testid="publish-repository-dialog" className="max-w-lg min-w-0 overflow-hidden">
        <DialogHeader>
          <DialogTitle>Publish repository</DialogTitle>
          <DialogDescription>
            Creates a private repository on your GitHub account with your own GitHub CLI sign-in, adds it as origin and pushes the current branch.
            With no commits yet, the repository is created and added first and nothing is pushed.
          </DialogDescription>
        </DialogHeader>
        {result ? (
          <p role="status" data-testid="publish-repository-result" data-state={result.state} className="text-ui-sm">
            {result.message}
          </p>
        ) : (
          <div className="space-y-3">
            <label className="block space-y-1.5">
              <span className="text-ui-sm font-medium text-foreground">Repository name</span>
              <Input value={name} disabled={busy} spellCheck={false} data-testid="publish-repository-name" onChange={(event) => setName(event.target.value)} />
            </label>
            <label className="block space-y-1.5">
              <span className="text-ui-sm font-medium text-foreground">Description (optional)</span>
              <Input value={description} disabled={busy} data-testid="publish-repository-description" onChange={(event) => setDescription(event.target.value)} />
            </label>
            <label className="flex items-start gap-2 text-ui-sm">
              <Checkbox checked={confirmed} disabled={busy} data-testid="publish-repository-confirm" onCheckedChange={(checked) => setConfirmed(checked === true)} />
              <span>I confirm creating a private repository named {name.trim() || "…"} on my GitHub account.</span>
            </label>
            {error ? (
              <p role="alert" className="text-ui-sm text-destructive break-words" data-testid="publish-repository-error">
                {error}
              </p>
            ) : null}
          </div>
        )}
        <DialogFooter>
          <Button type="button" variant="ghost" disabled={busy} onClick={onClose}>
            {result ? "Close" : "Cancel"}
          </Button>
          {result ? null : (
            <Button type="button" disabled={busy || !confirmed || !name.trim()} data-testid="publish-repository-submit" onClick={() => void publish()}>
              {busy ? "Publishing…" : "Publish"}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
