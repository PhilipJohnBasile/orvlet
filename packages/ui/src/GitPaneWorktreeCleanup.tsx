// Opt-in cleanup of old worktrees (specs/worktrees.md, "Cleaning up old worktrees"). Nothing is
// removed until the user confirms the list; the Host re-checks every selected worktree.
import { useCallback, useEffect, useState } from "react";
import type { GitWorktreeCleanupCandidate, GitWorktreeCleanupListResult } from "@orvlet/shared";
import { resolveWorktreePreferences } from "@orvlet/shared";
import { LoaderIcon } from "lucide-react";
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
import { toast } from "@/components/ui/toast.js";
import { isWorktreeTaskRunning, useCloseWorktreeProjectEntries } from "@/git-action-menu/useWorktreeRemoval.js";
import { collectLiveWorktreePaths } from "@/lib/workspaceRemovalSafety.js";
import { listLiveSessionsIndexes } from "@/v4/sessionsIndexRegistry.js";
import { useServices } from "@/hooks/useServices.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { getErrorMessage } from "@/lib/errorMessage.js";
import { logger } from "@/logger.js";

/** "1.2 GB", "340 MB", "12 KB": the space a worktree folder uses. */
export function formatWorktreeSize(bytes: number): string {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
  if (bytes >= 1024 ** 2) return `${Math.round(bytes / 1024 ** 2)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

function describeCandidate(candidate: GitWorktreeCleanupCandidate, now: number): string {
  const created = candidate.createdAt ? Date.parse(candidate.createdAt) : Number.NaN;
  const days = Number.isFinite(created) ? Math.floor((now - created) / (24 * 60 * 60 * 1000)) : null;
  const age = days === null ? "" : days < 1 ? ", created today" : `, created ${days} ${days === 1 ? "day" : "days"} ago`;
  const size = typeof candidate.sizeBytes === "number" ? `${formatWorktreeSize(candidate.sizeBytes)}, ` : "";
  return candidate.reason === "merged"
    ? `${size}Merged into ${candidate.containedIn}${age}. No uncommitted changes.`
    : `${size}No new commits${age}. No uncommitted changes.`;
}

export function GitPaneWorktreeCleanup({
  workspacePath,
  workspaceIdentity,
  worktreePaths,
  refreshToken,
  onChanged,
}: {
  workspacePath: string;
  workspaceIdentity?: string;
  /** The listed worktrees; the ones with a live task known to this window are excluded. */
  worktreePaths: readonly string[];
  /** Changes when the worktree list was refreshed. */
  refreshToken: unknown;
  onChanged: () => void;
}) {
  const { gitService } = useServices();
  const { settings } = useSettings();
  const closeEntries = useCloseWorktreeProjectEntries();
  const preferences = resolveWorktreePreferences(settings?.gitWorkflow);
  const enabled = preferences.autoCleanup;
  const days = preferences.autoCleanupAfterDays;
  const [result, setResult] = useState<GitWorktreeCleanupListResult | null>(null);
  const [review, setReview] = useState<GitWorktreeCleanupListResult | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [pending, setPending] = useState(false);
  const [loading, setLoading] = useState(false);

  // A string key keeps the effect from re-running for an equal list with a new identity.
  const pathsKey = JSON.stringify(worktreePaths);
  const excludePaths = useCallback(() => {
    const livePaths = collectLiveWorktreePaths(listLiveSessionsIndexes());
    return (JSON.parse(pathsKey) as string[])
      .filter((path) => path && (isWorktreeTaskRunning(path) || livePaths.has(path)));
  }, [pathsKey]);

  useEffect(() => {
    if (!enabled) {
      setResult(null);
      return;
    }
    let cancelled = false;
    void gitService
      .listWorktreeCleanupCandidates({
        workspacePath,
        ...(workspaceIdentity ? { workspaceIdentity } : {}),
        olderThanDays: days,
        excludePaths: excludePaths(),
      })
      .then((next) => {
        if (!cancelled) setResult(next);
      })
      .catch((error: unknown) => {
        logger.warn("[GitWorktrees] Could not list cleanup candidates", { error: getErrorMessage(error) });
        if (!cancelled) setResult(null);
      });
    return () => {
      cancelled = true;
    };
  }, [days, enabled, excludePaths, gitService, refreshToken, workspaceIdentity, workspacePath]);

  const now = Date.now();

  // Always available (row 2569): the same list and confirmation, asked for on demand even when the opt-in offer is off.
  const reviewOnDemand = async () => {
    setLoading(true);
    try {
      const next = await gitService.listWorktreeCleanupCandidates({
        workspacePath,
        ...(workspaceIdentity ? { workspaceIdentity } : {}),
        olderThanDays: days,
        excludePaths: excludePaths(),
      });
      setResult(next);
      if (next.candidates.length === 0) {
        const why = next.kept[0] ? ` For example ${next.kept[0].branch ?? next.kept[0].path}: ${next.kept[0].reason}` : "";
        toast(`No worktree can be cleaned up.${why}`);
        return;
      }
      openReview(next);
    } catch (error) {
      toast(getErrorMessage(error), { variant: "warning" });
    } finally {
      setLoading(false);
    }
  };

  const hasOffer = enabled && result !== null && result.candidates.length > 0;
  const count = result?.candidates.length ?? 0;
  // Keep a background refresh from changing what the user is confirming.
  const openReview = (snapshot: GitWorktreeCleanupListResult | null) => {
    setSelected(new Set());
    setReview(snapshot);
  };

  const removeSelected = async () => {
    if (!review || pending || !selected.size) return;
    const reviewed = review.candidates
      .filter((entry) => selected.has(entry.path) && entry.reviewStamp)
      .map(({ path, reviewStamp }) => ({ path, reviewStamp }));
    if (reviewed.length !== selected.size) return;
    setPending(true);
    try {
      const outcome = await gitService.cleanupWorktrees({
        workspacePath,
        ...(workspaceIdentity ? { workspaceIdentity } : {}),
        olderThanDays: days,
        excludePaths: excludePaths(),
        worktreePaths: reviewed.map((entry) => entry.path),
        reviewed,
      });
      for (const path of outcome.removed) closeEntries(path);
      const parts = [`Removed ${outcome.removed.length} ${outcome.removed.length === 1 ? "worktree" : "worktrees"}; branches were kept.`];
      if (outcome.skipped.length > 0) parts.push(`Kept ${outcome.skipped.length} that changed since the list was shown.`);
      if (outcome.failed.length > 0) parts.push(`${outcome.failed.length} could not be removed: ${outcome.failed[0]!.message}`);
      toast(parts.join(" "), outcome.failed.length > 0 || outcome.skipped.length > 0 ? { variant: "warning" } : undefined);
      openReview(null);
    } catch (error) {
      toast(getErrorMessage(error), { variant: "warning" });
    } finally {
      setPending(false);
      onChanged();
    }
  };

  return (
    <>
      {hasOffer ? null : (
        <div className="flex">
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={loading}
            onClick={() => void reviewOnDemand()}
            data-testid="git-worktree-cleanup-manual"
          >
            {loading ? <LoaderIcon className="animate-spin" /> : null}
            Clean up old worktrees…
          </Button>
        </div>
      )}
      {hasOffer ? (
      <div
        className="flex items-center gap-2 rounded-md border border-border px-2 py-1.5"
        data-testid="git-worktree-cleanup-offer"
      >
        <p className="min-w-0 flex-1 text-ui-base text-foreground">
          {count} {count === 1 ? "worktree can" : "worktrees can"} be cleaned up.
        </p>
        <Button type="button" size="sm" variant="ghost" onClick={() => openReview(result)} data-testid="git-worktree-cleanup-review">
          Review…
        </Button>
      </div>
      ) : null}
      {review ? <Dialog open onOpenChange={(open) => !pending && !open && openReview(null)}>
        <DialogContent className="max-w-lg gap-4" data-testid="git-worktree-cleanup-dialog">
          <DialogHeader>
            <DialogTitle>Clean up worktrees</DialogTitle>
            <DialogDescription>
              Select the worktrees you want to remove. Each folder is checked again before deletion.
              Orvlet keeps the branches.
              {review.candidates.some((candidate) => !candidate.reviewStamp)
                ? " Update the Host to review disabled worktrees."
                : null}
            </DialogDescription>
          </DialogHeader>
          <ul className="flex max-h-72 flex-col gap-1 overflow-y-auto">
            {review.candidates.map((candidate) => (
              <li key={candidate.path}>
                <label className="flex items-start gap-2 text-ui-base text-foreground">
                  <Checkbox
                    className="mt-0.5"
                    disabled={pending || !candidate.reviewStamp}
                    checked={selected.has(candidate.path)}
                    onCheckedChange={(checked) =>
                      setSelected((current) => {
                        const next = new Set(current);
                        if (checked === true) next.add(candidate.path);
                        else next.delete(candidate.path);
                        return next;
                      })
                    }
                  />
                  <span className="min-w-0">
                    <span className="block truncate">{candidate.branch ?? candidate.path}</span>
                    {candidate.branch ? <span className="block break-all text-ui-sm text-foreground-subtle">{candidate.path}</span> : null}
                    <span className="block text-ui-sm text-foreground-subtle">{describeCandidate(candidate, now)}</span>
                  </span>
                </label>
              </li>
            ))}
          </ul>
          {review.kept.length > 0 ? (
            <p className="text-ui-sm text-foreground-subtle">
              {review.kept.length} other {review.kept.length === 1 ? "worktree is" : "worktrees are"} kept, for example:{" "}
              {review.kept[0]!.branch ?? review.kept[0]!.path}: {review.kept[0]!.reason}
            </p>
          ) : null}
          <DialogFooter>
            <Button type="button" variant="ghost" disabled={pending} onClick={() => openReview(null)}>
              Cancel
            </Button>
            <Button
              type="button"
              variant="destructive"
              disabled={pending || selected.size === 0}
              onClick={() => void removeSelected()}
              data-testid="git-worktree-cleanup-confirm"
            >
              {pending ? <LoaderIcon className="animate-spin" /> : null}
              Remove selected ({selected.size})
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog> : null}
    </>
  );
}
