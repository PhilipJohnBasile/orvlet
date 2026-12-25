/**
 * Find repositories… (specs/repository-clone-and-discovery.md): scan folders the user chose, only
 * when Scan is pressed, and open a found repository as a project.
 */
import { FolderOpen, FolderPlus, GitBranch, X } from "lucide-react";
import { useEffect, useState } from "react";
import type { RepositorySearchResult } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { requestOpenWorkspacePath } from "@/lib/workspaceOpenRequests.js";
import {
  formatRelativeTime,
  readLastSearchFolders,
  rememberSearchFolders,
} from "@/repositories/repositoryDialogs.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";

export function FindRepositoriesDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const services = useBaseWorkspaceServices();
  const platform = useOptionalPlatform();
  const [folders, setFolders] = useState<string[]>(() => readLastSearchFolders());
  const [suggested, setSuggested] = useState<string[]>([]);
  const [depth, setDepth] = useState(3);
  const [scanning, setScanning] = useState(false);
  const [result, setResult] = useState<RepositorySearchResult | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    // Only checks whether ~/git and ~/Developer exist; nothing is scanned until Scan is pressed.
    void services.gitService
      .getDefaultRepositorySearchFolders()
      .then(setSuggested)
      .catch(() => setSuggested([]));
  }, [open, services.gitService]);

  const updateFolders = (next: string[]) => {
    setFolders(next);
    rememberSearchFolders(next);
  };
  const addFolder = (folder: string) => {
    if (!folders.includes(folder)) updateFolders([...folders, folder]);
  };
  const chooseFolder = async () => {
    const chosen = await platform?.selectDirectory();
    if (chosen) addFolder(chosen);
  };
  const scan = async () => {
    setScanning(true);
    setError(null);
    try {
      setResult(await services.gitService.findRepositories({ roots: folders, maxDepth: depth }));
    } catch (scanError) {
      setError(scanError instanceof Error ? scanError.message : String(scanError));
    } finally {
      setScanning(false);
    }
  };

  const unusedSuggestions = suggested.filter((folder) => !folders.includes(folder));

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent data-testid="find-repositories-dialog" className="max-w-2xl min-w-0 overflow-hidden">
        <DialogHeader>
          <DialogTitle>Find repositories</DialogTitle>
          <DialogDescription>
            Scans only the folders you add, when you press Scan. Nothing runs in the background.
          </DialogDescription>
        </DialogHeader>
        <div className="min-w-0 space-y-3">
          <div className="flex min-w-0 flex-wrap items-center gap-2" data-testid="find-repositories-folders">
            {folders.map((folder) => (
              <span
                key={folder}
                className="inline-flex max-w-full min-w-0 items-center gap-1 rounded-md border border-border bg-card px-2 py-0.5 text-ui-sm text-foreground"
              >
                <span className="truncate" title={folder}>
                  {folder}
                </span>
                <button
                  type="button"
                  aria-label={`Remove ${folder}`}
                  className="text-foreground-subtle hover:text-foreground"
                  onClick={() => updateFolders(folders.filter((entry) => entry !== folder))}
                >
                  <X className="size-3" />
                </button>
              </span>
            ))}
            <Button type="button" variant="outline" size="sm" onClick={() => void chooseFolder()}>
              <FolderPlus />
              Add folder…
            </Button>
            {unusedSuggestions.map((folder) => (
              <Button key={folder} type="button" variant="ghost" size="sm" title={folder} onClick={() => addFolder(folder)}>
                Add {folder.split("/").slice(-1)[0]}
              </Button>
            ))}
          </div>
          <div className="flex items-center gap-3 text-ui-sm text-foreground-subtle">
            <label className="flex items-center gap-2">
              Depth
              <Select value={String(depth)} onValueChange={(nextValue) => setDepth(Number(nextValue))}>
<SelectTrigger size="sm" className="h-7 text-ui-sm" data-testid="find-repositories-depth">
<SelectValue />
</SelectTrigger>
<SelectContent>
                {[1, 2, 3, 4, 5, 6].map((value) => (
                  <SelectItem value={String(value)} key={value}>
                    {value}
                  </SelectItem>
                ))}
              </SelectContent>
</Select>
            </label>
            {result ? (
              <span data-testid="find-repositories-summary">
                {result.repositories.length === 1 ? "1 repository" : `${result.repositories.length} repositories`}
                {result.truncated ? " (stopped at the scan limit)" : ""}
                {result.skippedRoots.length > 0 ? ` · ${result.skippedRoots.length} folder(s) not found` : ""}
              </span>
            ) : null}
          </div>
          {error ? (
            <p role="alert" className="text-ui-sm text-destructive">
              {error}
            </p>
          ) : null}
          <div className="max-h-80 min-w-0 overflow-x-hidden overflow-y-auto rounded-lg border border-border" data-testid="find-repositories-results">
            {result && result.repositories.length > 0 ? (
              <ul className="divide-y divide-border">
                {result.repositories.map((repository) => (
                  <li key={repository.path} className="flex min-w-0 items-center gap-3 px-3 py-2">
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2">
                        <span className="truncate text-ui-base font-medium text-foreground">{repository.name}</span>
                        <span className="inline-flex shrink-0 items-center gap-1 text-ui-xs text-foreground-subtle">
                          <GitBranch className="size-3" />
                          {repository.branch ?? (repository.isDetached ? "detached" : "unknown")}
                        </span>
                      </div>
                      <div className="truncate text-ui-xs text-foreground-subtle" title={repository.path}>
                        {repository.path}
                      </div>
                      <div className="truncate text-ui-xs text-foreground-subtlest">
                        {repository.lastCommit
                          ? `${repository.lastCommit.subject} · ${formatRelativeTime(repository.lastCommit.timeMs)}`
                          : "No commits yet"}
                      </div>
                    </div>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => {
                        requestOpenWorkspacePath(repository.path);
                        onOpenChange(false);
                      }}
                    >
                      <FolderOpen />
                      Open
                    </Button>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="px-3 py-6 text-center text-ui-sm text-foreground-subtle">
                {result ? "No repositories found." : folders.length === 0 ? "Add a folder to scan." : "Press Scan to search these folders."}
              </p>
            )}
          </div>
        </div>
        <DialogFooter>
          <Button type="button" variant="ghost" onClick={() => onOpenChange(false)}>
            Close
          </Button>
          <Button
            type="button"
            disabled={folders.length === 0 || scanning}
            data-testid="find-repositories-scan"
            onClick={() => void scan()}
          >
            {scanning ? "Scanning…" : "Scan"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
