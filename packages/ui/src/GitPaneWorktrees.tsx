/* oxlint-disable eslint(max-lines) -- The worktree section keeps list, create, apply, remove and cleanup together because each depends on the same Host refresh. */
import { useCallback, useEffect, useState } from "react";
import type {
  GitWorktreeApplyMode,
  GitWorktreeApplyResult,
  GitWorktreeCreateResult,
  GitWorktreeEntry,
  GitWorktreePruneResult,
} from "@orvlet/shared";
import { FolderGit2Icon, GitMergeIcon, LoaderIcon, PlusIcon, RefreshCw, Trash2Icon } from "lucide-react";
import { resolveWorktreePreferences } from "@orvlet/shared";
import { cn } from "@/components/lib/utils.js";
import { Badge } from "@/components/ui/badge.js";
import { Button } from "@/components/ui/button.js";
import { Checkbox } from "@/components/ui/checkbox.js";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog.js";
import { Input } from "@/components/ui/input.js";
import { Label } from "@/components/ui/label.js";
import { toast } from "@/components/ui/toast.js";
import { useGitWorktrees } from "@/git-action-menu/useGitWorktrees.js";
import { useWorktreeParking } from "@/git-action-menu/useWorktreeParking.js";
import { useWorktreeRemoval } from "@/git-action-menu/useWorktreeRemoval.js";
import {
  reportWorktreeFolderTrust,
  reportWorktreeSetup,
} from "@/git-action-menu/worktreeEnvironmentFeedback.js";
import { requestOpenWorktreeTask } from "@/git-action-menu/worktreeTaskEvents.js";
import { worktreeFolderLabel } from "@/git-action-menu/worktreeFolderLabel.js";
import { GitPaneWorktreeCleanup } from "@/GitPaneWorktreeCleanup.js";
import { GitPaneWorktreeRecovery } from "@/GitPaneWorktreeRecovery.js";
import { useConfirmDialog } from "@/hooks/useConfirmDialog.js";
import { useServices } from "@/hooks/useServices.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { useOptionalBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { getErrorMessage } from "@/lib/errorMessage.js";
import { logger } from "@/logger.js";

/** Worktree tasks are opened as local projects; a remote workspace can create (on its host), list, apply and remove, but not open one as a task (specs/ssh-remote-workspaces.md, row 1919). */
export function canOpenWorktreeTasks(workspaceIdentity?: string): boolean {
  return !workspaceIdentity?.trim();
}

function shortPath(path: string): string {
  const parts = path.split(/[\\/]/).filter(Boolean);
  return parts.length <= 3 ? path : `…/${parts.slice(-3).join("/")}`;
}

/**
 * Whether "Bring uncommitted changes" can apply to the chosen base: the changes belong to the
 * current checkout, so the worktree must start at its HEAD (empty means the settings' default).
 */
export function canCarryChangesFromBase(base: string, currentBranch: string | null | undefined, defaultIsHead: boolean): boolean {
  const trimmed = base.trim();
  if (!trimmed) return defaultIsHead;
  return trimmed === "HEAD" || (Boolean(currentBranch) && trimmed === currentBranch);
}

/** One line for the toast after creation: copies, files left alone, sparse checkout. */
export function describeCreatedWorktree(result: GitWorktreeCreateResult): string {
  const parts = [`Created ${result.branch}`];
  const copied = result.copiedFiles.length;
  if (copied > 0) parts.push(`copied ${copied} ${copied === 1 ? "file" : "files"}`);
  const notices = result.includeNotices?.length ?? 0;
  if (notices > 0) parts.push(`left ${notices} ${notices === 1 ? "file" : "files"} alone (symbolic links, files Git does not ignore, existing files)`);
  if (result.sparseCheckout?.status === "applied") parts.push(`sparse checkout of ${result.sparseCheckout.paths.length} ${result.sparseCheckout.paths.length === 1 ? "directory" : "directories"}`);
  if (result.carriedChanges?.status === "carried") parts.push("brought uncommitted changes");
  return `${parts.join(", ")}.`;
}

export function NewWorktreeTaskDialog({
  open,
  onOpenChange,
  workspacePath,
  workspaceIdentity,
  defaultBaseRef,
  onCreated,
  permanent = false,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  workspacePath: string;
  workspaceIdentity?: string;
  /** The checkout's current branch; prefilled when new worktrees start from HEAD. */
  defaultBaseRef?: string | null;
  onCreated?: () => void;
  /** A permanent worktree (specs/worktrees.md, "Permanent worktrees"): a project that stays until you remove it. */
  permanent?: boolean;
}) {
  const { gitService } = useServices();
  const { settings } = useSettings();
  const preferences = resolveWorktreePreferences(settings?.gitWorkflow);
  const branchPrefix = preferences.branchPrefix;
  const startsAtHead = preferences.baseRef === "head";
  const sparsePaths = preferences.sparsePaths;
  const environmentService = useOptionalBaseWorkspaceServices()?.environmentService ?? null;
  const [title, setTitle] = useState("");
  const [baseRef, setBaseRef] = useState("");
  const [copyIncluded, setCopyIncluded] = useState(false);
  const [includeEntries, setIncludeEntries] = useState<string[] | null>(null);
  const [branches, setBranches] = useState<string[]>([]);
  const [changedFiles, setChangedFiles] = useState<number | null>(null);
  const [carry, setCarry] = useState(false);
  const [useSparse, setUseSparse] = useState(true);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setTitle("");
    setBaseRef(startsAtHead ? (defaultBaseRef ?? "") : "");
    setCopyIncluded(false);
    setCarry(false);
    setUseSparse(true);
    setError(null);
    setIncludeEntries(null);
    setChangedFiles(null);
    let cancelled = false;
    void gitService
      .readWorktreeInclude({ workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}) })
      .then((result) => {
        if (cancelled) return;
        const entries = result.exists ? result.entries : [];
        setIncludeEntries(entries);
        // A repository with a .worktreeinclude file copies its ignored setup files by default.
        setCopyIncluded(entries.length > 0);
      })
      .catch(() => {
        if (!cancelled) setIncludeEntries([]);
      });
    void gitService
      .getLocalBranches({ workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}) })
      .then((result) => {
        if (!cancelled) setBranches(result.branches.map((branch) => branch.name));
      })
      .catch(() => {
        if (!cancelled) setBranches([]);
      });
    void gitService
      .refresh({ workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}) })
      .then((result) => {
        if (cancelled) return;
        const paths = new Set([...result.unstagedChanges, ...result.stagedChanges].map((change) => change.path));
        setChangedFiles(paths.size);
      })
      .catch(() => {
        if (!cancelled) setChangedFiles(0);
      });
    return () => {
      cancelled = true;
    };
  }, [defaultBaseRef, gitService, open, startsAtHead, workspaceIdentity, workspacePath]);

  const canOpenTask = canOpenWorktreeTasks(workspaceIdentity);
  const carryAvailable = canCarryChangesFromBase(baseRef, defaultBaseRef, startsAtHead) && (changedFiles ?? 0) > 0;
  const carrying = carry && carryAvailable;
  const sparseApplies = sparsePaths.length > 0 && useSparse && !carrying;
  const handleCreate = async () => {
    setPending(true);
    setError(null);
    try {
      const base = baseRef.trim();
      const result = await gitService.createWorktree({
        workspacePath,
        ...(workspaceIdentity ? { workspaceIdentity } : {}),
        title: title.trim() || undefined,
        // Carrying changes starts the worktree at HEAD (the current branch's exact state).
        ...(carrying ? { baseRef: "HEAD", carryUncommittedChanges: true } : base ? { baseRef: base } : {}),
        copyIncludedFiles: copyIncluded,
        ...(permanent ? { permanent: true } : {}),
        ...(sparsePaths.length > 0 && !useSparse ? { sparseCheckoutDisabled: true } : {}),
      });
      logger.info("[GitWorktrees] Created worktree", { branch: result.branch });
      toast(describeCreatedWorktree(result));
      if (result.fetch?.status === "failed") toast(result.fetch.message, { variant: "warning" });
      if (result.baseSelection?.message) toast(result.baseSelection.message, { variant: "warning" });
      if (result.branchNaming?.source === "fallback") toast(result.branchNaming.message ?? "The default branch name was used.", { variant: "warning" });
      if (result.sparseCheckout?.status === "failed") toast(result.sparseCheckout.message, { variant: "warning" });
      if (result.carriedChanges?.status === "failed") toast(result.carriedChanges.message, { variant: "warning" });
      onOpenChange(false);
      onCreated?.();
      // Environment setup belongs to the local Host; remote worktrees report nothing here.
      if (canOpenTask) reportWorktreeFolderTrust(result);
      if (canOpenTask) reportWorktreeSetup(result, environmentService);
      if (canOpenTask && result.carriedChanges?.status !== "failed") requestOpenWorktreeTask({ worktreePath: result.worktreePath, fromWorkspaceKey: workspaceIdentity?.trim() || workspacePath });
    } catch (nextError) {
      setError(getErrorMessage(nextError));
    } finally {
      setPending(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(next) => !pending && onOpenChange(next)}>
      <DialogContent className="max-w-lg gap-4" data-testid="git-new-worktree-dialog">
        <DialogHeader>
          <DialogTitle>{permanent ? "New permanent worktree" : "New worktree task"}</DialogTitle>
          <DialogDescription>
            Creates a separate checkout on a new <code>{branchPrefix}…</code> branch
            {canOpenTask ? (permanent ? " and opens it as its own project, where you can start several tasks." : " and opens it as its own project for a new task.") : "."} Your current
            checkout is not changed.
            {permanent ? " It stays until you remove it: Orvlet never cleans it up on its own." : ""}
          </DialogDescription>
        </DialogHeader>
        <form
          className="flex flex-col gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            void handleCreate();
          }}
        >
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="git-worktree-title">{permanent ? "Name" : "Task name"}</Label>
            <Input
              id="git-worktree-title"
              value={title}
              placeholder="fix-login-redirect"
              autoFocus
              onChange={(event) => setTitle(event.target.value)}
            />
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="git-worktree-base">Starting branch</Label>
            <Input
              id="git-worktree-base"
              aria-label="Starting branch"
              list="git-worktree-base-branches"
              value={baseRef}
              placeholder={startsAtHead ? "HEAD" : "Remote default branch"}
              onChange={(event) => setBaseRef(event.target.value)}
            />
            <datalist id="git-worktree-base-branches">
              {branches.map((branch) => (
                <option key={branch} value={branch} />
              ))}
            </datalist>
            <span className="text-ui-sm text-foreground-subtle">
              Any branch, tag or commit.{" "}
              {startsAtHead
                ? "Empty starts at the current HEAD."
                : "Empty starts at the remote default branch (Settings → Git)."}
            </span>
          </div>
          <label className="flex items-start gap-2 text-ui-base text-foreground">
            <Checkbox
              aria-label="Bring uncommitted changes"
              checked={carrying}
              disabled={!carryAvailable}
              onCheckedChange={(checked) => setCarry(checked === true)}
              className="mt-0.5"
            />
            <span>
              Bring uncommitted changes
              <span className="block text-foreground-subtle" data-testid="git-new-worktree-carry-hint">
                {changedFiles === null
                  ? "Checking…"
                  : changedFiles === 0
                    ? "There are no uncommitted changes."
                    : !canCarryChangesFromBase(baseRef, defaultBaseRef, startsAtHead)
                      ? `Only when starting from the current branch${defaultBaseRef ? ` (${defaultBaseRef})` : ""}.`
                      : `${changedFiles} changed ${changedFiles === 1 ? "file" : "files"}, staged state kept. Your checkout keeps them too.`}
              </span>
            </span>
          </label>
          <label className="flex items-start gap-2 text-ui-base text-foreground">
            <Checkbox
              aria-label="Copy files listed in .worktreeinclude"
              checked={copyIncluded}
              disabled={!includeEntries || includeEntries.length === 0}
              onCheckedChange={(checked) => setCopyIncluded(checked === true)}
              className="mt-0.5"
            />
            <span>
              Copy files listed in <code>.worktreeinclude</code>
              <span className="block text-foreground-subtle">
                {includeEntries === null
                  ? "Checking…"
                  : includeEntries.length === 0
                    ? "No .worktreeinclude file in this repository."
                    : `Git-ignored files matching: ${includeEntries.slice(0, 4).join(", ")}${includeEntries.length > 4 ? ", …" : ""}. Existing files are not overwritten.`}
              </span>
            </span>
          </label>
          {sparsePaths.length > 0 ? (
            <label className="flex items-start gap-2 text-ui-base text-foreground">
              <Checkbox
                aria-label="Sparse checkout"
                checked={sparseApplies}
                disabled={carrying}
                onCheckedChange={(checked) => setUseSparse(checked === true)}
                className="mt-0.5"
              />
              <span>
                Sparse checkout
                <span className="block text-foreground-subtle" data-testid="git-new-worktree-sparse-hint">
                  {carrying
                    ? "Not used when bringing uncommitted changes."
                    : `Only ${sparsePaths.slice(0, 3).join(", ")}${sparsePaths.length > 3 ? ", …" : ""} and the files at the root (Settings → Git).`}
                </span>
              </span>
            </label>
          ) : null}
          {error ? <p className="text-ui-base text-destructive">{error}</p> : null}
          <DialogFooter>
            <Button type="button" variant="ghost" disabled={pending} onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button type="submit" disabled={pending} data-testid="git-new-worktree-create">
              {pending ? <LoaderIcon className="animate-spin" /> : null}
              {permanent ? "Create permanent worktree" : "Create worktree"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** Apply target: the worktree and the checkout its branch is applied to. */
export interface ApplyWorktreeTarget {
  path: string;
  branch: string | null;
  /** The checkout that receives the commits (the parent project when opened from the worktree). */
  workspacePath: string;
  workspaceIdentity?: string;
}

export function ApplyWorktreeDialog({
  worktree,
  onClose,
  onApplied,
}: {
  worktree: ApplyWorktreeTarget | null;
  onClose: () => void;
  onApplied: () => void;
}) {
  const workspaceIdentity = worktree?.workspaceIdentity;
  const workspacePath = worktree?.workspacePath ?? "";
  const { gitService } = useServices();
  const [mode, setMode] = useState<GitWorktreeApplyMode>("merge");
  const [squashMessage, setSquashMessage] = useState("");
  const [removeAfterApply, setRemoveAfterApply] = useState(false);
  const [pending, setPending] = useState(false);
  const [result, setResult] = useState<GitWorktreeApplyResult | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setMode("merge");
    setSquashMessage("");
    setRemoveAfterApply(false);
    setResult(null);
    setError(null);
  }, [worktree?.path]);

  const apply = async () => {
    if (!worktree) return;
    setPending(true);
    setError(null);
    try {
      const next = await gitService.applyWorktree({
        workspacePath,
        ...(workspaceIdentity ? { workspaceIdentity } : {}),
        worktreePath: worktree.path,
        mode,
        ...(mode === "squash" ? { squashMessage, removeAfterApply } : {}),
      });
      setResult(next);
      if (next.status === "applied" || next.status === "conflict") onApplied();
    } catch (nextError) {
      setError(getErrorMessage(nextError));
    } finally {
      setPending(false);
    }
  };

  const abort = async () => {
    setPending(true);
    try {
      const aborted = await gitService.abortWorktreeApply({ workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}) });
      toast(aborted.message);
      setResult(null);
      onApplied();
    } catch (nextError) {
      setError(getErrorMessage(nextError));
    } finally {
      setPending(false);
    }
  };

  return (
    <Dialog open={worktree !== null} onOpenChange={(next) => !next && !pending && onClose()}>
      <DialogContent className="max-w-lg gap-4" data-testid="git-apply-worktree-dialog">
        <DialogHeader>
          <DialogTitle>Apply to local checkout</DialogTitle>
          <DialogDescription>
            Brings the commits of <code>{worktree?.branch}</code> into this project's checkout.
            Uncommitted work in the worktree is not included. Conflicts are left for you to resolve.
          </DialogDescription>
        </DialogHeader>
        {result ? (
          <div className="flex flex-col gap-2 text-ui-base" data-testid="git-apply-worktree-result">
            <p className={cn(result.status === "conflict" || result.status === "refused" ? "text-warning" : "text-foreground")}>
              {result.message}
            </p>
            {result.conflictedPaths.length > 0 ? (
              <ul className="max-h-40 overflow-auto rounded-md border border-border px-2 py-1 font-mono text-ui-sm">
                {result.conflictedPaths.map((path) => (
                  <li key={path}>{path}</li>
                ))}
              </ul>
            ) : null}
            {result.detail && result.status !== "applied" ? (
              <pre className="max-h-32 overflow-auto whitespace-pre-wrap rounded-md bg-input px-2 py-1 text-ui-sm text-foreground-subtle">
                {result.detail}
              </pre>
            ) : null}
          </div>
        ) : (
          <div className="flex flex-col gap-2 text-ui-base" role="radiogroup" aria-label="Apply mode">
            {(
              [
                ["merge", "Merge", "Creates a merge commit on the current branch."],
                ["cherry-pick", "Cherry-pick", "Copies each commit onto the current branch."],
                ["squash", "Squash", "Combines all commits into one new commit on the current branch."],
              ] as const
            ).map(([value, label, hint]) => (
              <label key={value} className="flex items-start gap-2">
                <input
                  type="radio"
                  name="git-apply-mode"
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
            {mode === "squash" ? (
              <div className="flex flex-col gap-2 pl-5" data-testid="git-apply-squash-options">
                <textarea
                  aria-label="Squash commit message"
                  className="min-h-16 rounded-md border border-input-border bg-input px-2 py-1 text-ui-base"
                  placeholder="Commit message (empty: a summary of the branch's commits)"
                  value={squashMessage}
                  maxLength={10_000}
                  onChange={(event) => setSquashMessage(event.target.value)}
                />
                <label className="flex items-start gap-2">
                  <Checkbox
                    aria-label="Remove the worktree and its branch afterwards"
                    checked={removeAfterApply}
                    onCheckedChange={(checked) => setRemoveAfterApply(checked === true)}
                  />
                  <span>
                    Remove the worktree and its branch afterwards
                    <span className="block text-foreground-subtle">
                      For a throwaway exploration. The branch&apos;s commits stay reachable as a backup ref.
                    </span>
                  </span>
                </label>
              </div>
            ) : null}
          </div>
        )}
        {result?.cleanup ? (
          <p className="text-ui-base text-foreground-subtle" data-testid="git-apply-worktree-cleanup">
            {result.cleanup.message}
          </p>
        ) : null}
        {error ? <p className="text-ui-base text-destructive">{error}</p> : null}
        <DialogFooter>
          {result?.status === "conflict" ? (
            <Button type="button" variant="outline" disabled={pending} onClick={() => void abort()}>
              Abort {mode === "cherry-pick" ? "cherry-pick" : mode === "squash" ? "squash" : "merge"}
            </Button>
          ) : null}
          <Button type="button" variant="ghost" disabled={pending} onClick={onClose}>
            {result ? "Close" : "Cancel"}
          </Button>
          {result ? null : (
            <Button type="button" disabled={pending} onClick={() => void apply()} data-testid="git-apply-worktree-confirm">
              {pending ? <LoaderIcon className="animate-spin" /> : null}
              Apply
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function GitPaneWorktrees({
  workspacePath,
  workspaceIdentity,
  defaultBaseRef,
  onRepositoryChanged,
}: {
  workspacePath: string;
  workspaceIdentity?: string;
  defaultBaseRef?: string | null;
  onRepositoryChanged?: () => void;
}) {
  const { gitService } = useServices();
  const requestConfirmation = useConfirmDialog();
  const removeWorktree = useWorktreeRemoval(gitService);
  const worktrees = useGitWorktrees({ workspacePath, workspaceIdentity, enabled: true });
  const [newDialogOpen, setNewDialogOpen] = useState(false);
  const [applyTarget, setApplyTarget] = useState<ApplyWorktreeTarget | null>(null);
  const [busyPath, setBusyPath] = useState<string | null>(null);
  const [cleanup, setCleanup] = useState<GitWorktreePruneResult | null>(null);
  const [existingOpen, setExistingOpen] = useState(false);
  const canOpenTask = canOpenWorktreeTasks(workspaceIdentity);
  const entries = worktrees.data?.worktrees.filter((entry) => !entry.isMain) ?? [];

  const refreshAll = useCallback(() => {
    void worktrees.refresh();
    onRepositoryChanged?.();
  }, [onRepositoryChanged, worktrees]);
  const parking = useWorktreeParking({ workspacePath, workspaceIdentity, onChanged: refreshAll });

  // Inside a worktree project, its own entry acts on the parent checkout recorded by the Host.
  const targetCheckoutFor = (entry: GitWorktreeEntry): string =>
    entry.isCurrent ? (entry.metadata?.parentWorkspacePath ?? workspacePath) : workspacePath;

  const handleRemove = async (entry: GitWorktreeEntry) => {
    setBusyPath(entry.path);
    try {
      await removeWorktree({
        parentWorkspacePath: targetCheckoutFor(entry),
        worktreePath: entry.path,
        branch: entry.branch,
        ...(entry.metadata?.permanent ? { permanent: true } : {}),
      });
    } finally {
      setBusyPath(null);
      refreshAll();
    }
  };

  const handleCleanup = async () => {
    setBusyPath("__cleanup__");
    try {
      const result = await gitService.pruneWorktrees({ workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}) });
      setCleanup(result);
      if (result.orphanedDirectories.length === 0) {
        toast(
          result.prunedMetadata.length > 0
            ? `Cleaned up ${result.prunedMetadata.length} stale ${result.prunedMetadata.length === 1 ? "entry" : "entries"}.`
            : "Nothing to clean up.",
        );
      }
    } catch (error) {
      toast(getErrorMessage(error));
    } finally {
      setBusyPath(null);
      void worktrees.refresh();
    }
  };

  const handleRemoveOrphan = async (directory: string) => {
    const confirmed = await requestConfirmation({
      title: "Delete orphaned directory?",
      description: `Git no longer tracks ${directory}. Deleting it permanently removes any files inside.`,
      confirmLabel: "Delete",
      confirmVariant: "destructive",
    });
    if (!confirmed) return;
    const result = await gitService.removeOrphanedWorktree({ workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}), directory, confirm: true });
    toast(result.message);
    setCleanup((current) =>
      current
        ? { ...current, orphanedDirectories: current.orphanedDirectories.filter((path) => path !== directory) }
        : current,
    );
  };

  return (
    <div className="flex flex-col gap-2" data-testid="git-worktrees-section">
      <div className="flex items-center gap-1.5">
        <Button
          type="button"
          size="sm"
          variant="outline"
          title={canOpenTask ? undefined : "Creates the worktree on the remote host; open it from the list below."}
          onClick={() => setNewDialogOpen(true)}
          data-testid="git-new-worktree-task"
        >
          <PlusIcon />
          New worktree task…
        </Button>
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={!canOpenTask}
          aria-expanded={existingOpen}
          onClick={() => setExistingOpen((open) => !open)}
          data-testid="git-existing-worktree"
        >
          <FolderGit2Icon />
          Existing worktree…
        </Button>
        <Button type="button" size="sm" variant="ghost" disabled={worktrees.loading} onClick={() => void worktrees.refresh()}>
          <RefreshCw className={cn(worktrees.loading && "animate-spin")} />
          Refresh
        </Button>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          disabled={busyPath !== null}
          onClick={() => void handleCleanup()}
          data-testid="git-worktree-cleanup"
        >
          Clean up…
        </Button>
      </div>
      {existingOpen ? (
        <div className="flex flex-col gap-1 rounded-md border border-border px-2 py-1.5" data-testid="git-existing-worktree-list">
          <p className="text-ui-sm text-foreground-subtle">
            Worktrees Orvlet did not create. Attaching one opens it in place; Orvlet never moves, renames, resets or removes it.
          </p>
          {entries.filter((entry) => !entry.isManaged && !entry.isCurrent && !entry.prunable && !entry.isBare).length === 0 ? (
            <p className="text-ui-base text-foreground-subtle">No other worktrees of this project.</p>
          ) : null}
          {entries
            .filter((entry) => !entry.isManaged && !entry.isCurrent && !entry.prunable && !entry.isBare)
            .map((entry) => (
              <div key={entry.path} className="flex items-center gap-2" data-testid="git-existing-worktree-row">
                <span className="min-w-0 flex-1 truncate text-ui-base" title={entry.path}>
                  {entry.branch ?? "(detached)"} · {shortPath(entry.path)}
                </span>
                {entry.isDetached ? <Badge variant="outline">Detached HEAD</Badge> : null}
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  onClick={() => {
                    requestOpenWorktreeTask({ worktreePath: entry.path });
                    setExistingOpen(false);
                  }}
                  data-testid="git-existing-worktree-attach"
                >
                  Attach
                </Button>
              </div>
            ))}
        </div>
      ) : null}
      {worktrees.error ? <p className="text-ui-base text-destructive">{worktrees.error}</p> : null}
      {!worktrees.error && worktrees.data && entries.length === 0 ? (
        <p className="text-ui-base text-foreground-subtle">No other worktrees. Create one to run a task in its own checkout.</p>
      ) : null}
      <ul className="flex flex-col gap-1">
        {entries.map((entry) => (
          <li
            key={entry.path}
            className="flex items-center gap-2 rounded-md border border-border px-2 py-1.5"
            data-testid="git-worktree-row"
          >
            <FolderGit2Icon className="size-4 shrink-0 text-foreground-subtle" />
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-1.5">
                <span className="truncate text-ui-base text-foreground">{entry.branch ?? "(detached)"}</span>
                {entry.isDetached && !entry.isBare ? <Badge variant="outline">Detached HEAD</Badge> : null}
                {entry.isDirty ? <Badge variant="outline">Local files</Badge> : null}
                {entry.prunable ? <Badge variant="destructive">Missing</Badge> : null}
                {entry.isCurrent ? <Badge variant="secondary">This project</Badge> : null}
                {!entry.isManaged ? <Badge variant="ghost">External</Badge> : null}
              </div>
              {worktreeFolderLabel(entry) ? (
                <div className="truncate text-ui-sm text-foreground-subtle" title={entry.path} data-testid="git-worktree-folder">
                  {worktreeFolderLabel(entry)}
                </div>
              ) : null}
            </div>
            {busyPath === entry.path ? <LoaderIcon className="size-4 animate-spin" /> : null}
            {canOpenTask && !entry.prunable && !entry.isCurrent ? (
              <Button type="button" size="sm" variant="ghost" onClick={() => requestOpenWorktreeTask({ worktreePath: entry.path })}>
                Open
              </Button>
            ) : null}
            {(!entry.isCurrent || entry.metadata) && entry.branch && !entry.prunable ? (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                onClick={() =>
                  setApplyTarget({ path: entry.path, branch: entry.branch, workspacePath: targetCheckoutFor(entry), workspaceIdentity })
                }
                data-testid="git-worktree-apply"
              >
                <GitMergeIcon />
                Apply…
              </Button>
            ) : null}
            {entry.isManaged && (!entry.isCurrent || entry.metadata) ? (
              <Button
                type="button"
                size="icon-sm"
                variant="ghost"
                aria-label="Remove worktree"
                disabled={busyPath !== null}
                onClick={() => void handleRemove(entry)}
                data-testid="git-worktree-remove"
              >
                <Trash2Icon />
              </Button>
            ) : null}
            {entry.isManaged && entry.metadata && !entry.locked && !entry.prunable ? (
              <Button type="button" size="sm" variant="ghost" disabled={!parking.canMutate || parking.busy !== null || busyPath !== null} title={!parking.canMutate ? "Recovery copies are available for local projects." : undefined} onClick={() => void parking.capture(entry)} data-testid="git-worktree-save-recovery">
                Save recovery copy…
              </Button>
            ) : null}
            {entry.isManaged && !entry.isMain && entry.metadata && !entry.locked && !entry.prunable ? (
              <Button type="button" size="sm" variant="ghost" disabled={!parking.canMutate || parking.busy !== null || busyPath !== null} onClick={() => void parking.park(entry)} data-testid="git-worktree-park">
                Park checkout…
              </Button>
            ) : null}
          </li>
        ))}
      </ul>
      <GitPaneWorktreeRecovery parking={parking} />
      {cleanup && cleanup.orphanedDirectories.length > 0 ? (
        <div className="flex flex-col gap-1 rounded-md border border-warning/40 px-2 py-1.5">
          <p className="text-ui-base text-foreground">Directories Git no longer tracks:</p>
          {cleanup.orphanedDirectories.map((directory) => (
            <div key={directory} className="flex items-center gap-2">
              <span className="min-w-0 flex-1 truncate text-ui-sm text-foreground-subtle" title={directory}>
                {shortPath(directory)}
              </span>
              <Button type="button" size="sm" variant="ghost" onClick={() => void handleRemoveOrphan(directory)}>
                Delete…
              </Button>
            </div>
          ))}
        </div>
      ) : null}
      <GitPaneWorktreeCleanup
        key={JSON.stringify([workspaceIdentity?.trim() || workspacePath, workspacePath])}
        workspacePath={workspacePath}
        workspaceIdentity={workspaceIdentity}
        worktreePaths={entries.map((entry) => entry.path)}
        refreshToken={worktrees.data}
        onChanged={refreshAll}
      />
      <NewWorktreeTaskDialog
        open={newDialogOpen}
        onOpenChange={setNewDialogOpen}
        workspacePath={workspacePath}
        workspaceIdentity={workspaceIdentity}
        defaultBaseRef={defaultBaseRef}
        onCreated={() => void worktrees.refresh()}
      />
      <ApplyWorktreeDialog
        worktree={applyTarget}
        onClose={() => setApplyTarget(null)}
        onApplied={refreshAll}
      />
    </div>
  );
}
