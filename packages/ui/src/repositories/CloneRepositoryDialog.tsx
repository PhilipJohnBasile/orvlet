/**
 * Clone repository… (specs/repository-clone-and-discovery.md): URL and destination. Clone starts the job on the
 * local Host and closes the dialog: the project's page opens at once with the progress, Cancel, a held first prompt
 * and Retry (row 3037, "Background clone"). The folder opens as a project when the clone succeeds.
 */
import { FolderOpen } from "lucide-react";
import { useEffect, useState } from "react";
import { resolveGhqClonePath, type CloneLayout } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog.js";
import { Input } from "@/components/ui/input.js";
import { Checkbox } from "@/components/ui/checkbox.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { startBackgroundClone } from "@/repositories/backgroundClone.js";
import { checkCloneForm, joinDestination, readLastCloneParent, rememberCloneParent } from "@/repositories/repositoryDialogs.js";

export function CloneRepositoryDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const services = useBaseWorkspaceServices();
  const platform = useOptionalPlatform();
  const [url, setUrl] = useState("");
  const [parent, setParent] = useState<string | null>(() => readLastCloneParent());
  const [name, setName] = useState("");
  const [nameEdited, setNameEdited] = useState(false);
  const [layout, setLayout] = useState<CloneLayout>("flat");
  const [httpsFallback, setHttpsFallback] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);

  const check = checkCloneForm(url, parent, name);
  const ghqPreview = layout === "ghq" && parent && url.trim() ? resolveGhqClonePath(parent, url) : null;
  const canClone = layout === "ghq" ? Boolean(ghqPreview?.ok) : check.canClone;
  useEffect(() => {
    if (!nameEdited) setName(check.suggestedName ?? "");
  }, [check.suggestedName, nameEdited]);
  useEffect(() => {
    if (!open) setError(null);
  }, [open]);

  const chooseParent = async () => {
    const chosen = await platform?.selectDirectory();
    if (chosen) {
      setParent(chosen);
      rememberCloneParent(chosen);
    }
  };

  const startClone = async () => {
    if (!canClone || !parent) return;
    setStarting(true);
    setError(null);
    try {
      const refusal = await startBackgroundClone(services.gitService, {
        url: url.trim(),
        destination: layout === "ghq" ? parent : joinDestination(parent, name),
        name: layout === "ghq" && ghqPreview?.ok ? ghqPreview.segments.at(-1) ?? name.trim() : name.trim(),
        layout,
        allowHttpsFallback: httpsFallback,
      });
      if (refusal) setError(refusal);
      else onOpenChange(false);
    } catch (startError) {
      setError(startError instanceof Error ? startError.message : String(startError));
    } finally {
      setStarting(false);
    }
  };

  const hint = error ?? (layout === "ghq" && ghqPreview && !ghqPreview.ok ? ghqPreview.reason : url.trim() ? check.hint : null);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent data-testid="clone-repository-dialog" className="max-w-lg min-w-0 overflow-hidden">
        <DialogHeader>
          <DialogTitle>Clone repository</DialogTitle>
          <DialogDescription>
            Uses your own Git with your existing credentials. Orvlet never stores a credential.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-4">
          <label className="block space-y-1.5">
            <span className="text-ui-sm font-medium text-foreground">Repository URL</span>
            <Input
              value={url}
              autoFocus
              disabled={starting}
              placeholder="https://github.com/org/repo.git or git@github.com:org/repo.git"
              spellCheck={false}
              data-testid="clone-repository-url"
              onChange={(event) => setUrl(event.target.value)}
            />
          </label>
          <div className="space-y-1.5">
            <span className="text-ui-sm font-medium text-foreground">Destination</span>
            <div className="flex items-center gap-2">
              <div
                className="min-w-0 flex-1 truncate rounded-md border border-input-border bg-input px-2 py-1 text-ui-sm text-foreground-subtle"
                title={parent ?? undefined}
                data-testid="clone-repository-parent"
              >
                {parent ?? "No folder chosen"}
              </div>
              <Button type="button" variant="outline" size="sm" disabled={starting} onClick={() => void chooseParent()}>
                <FolderOpen />
                Choose…
              </Button>
            </div>
            {layout === "flat" ? (
              <Input
                value={name}
                disabled={starting}
                aria-label="Folder name"
                placeholder="Folder name"
                spellCheck={false}
                data-testid="clone-repository-name"
                onChange={(event) => {
                  setName(event.target.value);
                  setNameEdited(true);
                }}
              />
            ) : null}
            <label className="flex items-start gap-2 text-ui-sm">
              <Checkbox
                checked={layout === "ghq"}
                data-testid="clone-repository-ghq-layout"
                onCheckedChange={(checked) => setLayout(checked === true ? "ghq" : "flat")}
              />
              <span>
                Use ghq folder layout
                <span className="block text-foreground-subtle">
                  Clones into <code>&lt;root&gt;/&lt;host&gt;/&lt;owner&gt;/&lt;repo&gt;</code>.
                </span>
              </span>
            </label>
            {layout === "ghq" && ghqPreview?.ok ? (
              <p className="truncate font-mono text-ui-xs text-foreground-subtle" data-testid="clone-repository-ghq-preview">
                {ghqPreview.destination}
              </p>
            ) : parent && name.trim() ? (
              <p className="truncate text-ui-xs text-foreground-subtle">{joinDestination(parent, name)}</p>
            ) : null}
          </div>
          <label className="flex items-start gap-2 text-ui-sm">
            <Checkbox checked={httpsFallback} data-testid="clone-repository-https-fallback" onCheckedChange={(checked) => setHttpsFallback(checked === true)} />
            <span>
              If an SSH key is refused, try HTTPS once
              <span className="block text-foreground-subtle">Off by default. Only an SSH address can fall back, once, and the clone page says so.</span>
            </span>
          </label>
          {hint ? (
            <p
              role={error ? "alert" : undefined}
              className={error ? "text-ui-sm whitespace-pre-wrap text-destructive" : "text-ui-sm text-foreground-subtle"}
              data-testid="clone-repository-hint"
            >
              {hint}
            </p>
          ) : null}
        </div>
        <DialogFooter>
          <Button type="button" variant="ghost" onClick={() => onOpenChange(false)}>
            Close
          </Button>
          <Button
            type="button"
            disabled={!canClone || starting}
            data-testid="clone-repository-submit"
            onClick={() => void startClone()}
          >
            Clone
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
