import { useCallback, useEffect, useRef, useState } from "react";
import type { GitWorktreeParkedCheckout, GitWorktreeReadiness } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { useServices } from "@/hooks/useServices.js";
import { useConfirmDialog } from "@/hooks/useConfirmDialog.js";
import { getErrorMessage } from "@/lib/errorMessage.js";
import { useOptionalTabStore } from "@/store/TabStoreProvider.js";

const EXPLANATIONS: Record<GitWorktreeReadiness["reason"], string> = {
  creating: "Creating the checkout. Submitted input waits in the task queue.",
  copying: "Copying required worktree files. Submitted input waits in the task queue.",
  running: "Worktree setup is running. Submitted input waits in the task queue.",
  complete: "Worktree setup finished.",
  "not-configured": "This worktree has no configured setup.",
  untrusted: "Review and enable the current project environment before retrying setup.",
  invalid: "Fix the invalid project environment before retrying setup.",
  "setup-failed": "Worktree setup failed. Submitted input is still held in the task queue.",
  "setup-cancelled":
    "Worktree setup was cancelled. Submitted input is still held in the task queue.",
  "setup-interrupted":
    "Worktree setup was interrupted. Retry explicitly; submitted input is still held.",
  "copy-failed": "Required worktree files were not copied. Fix .worktreeinclude, then retry setup.",
  "carry-failed":
    "Carried changes need recovery. Submitted input is still held; setup cannot retry yet.",
  "checkout-missing":
    "The checkout folder is missing. Task history and submitted input are retained.",
  "metadata-invalid": "Worktree metadata could not be verified. Submitted input is still held.",
};

export function WorktreeSetupStatusView({
  readiness,
  error,
  pending,
  readOnly,
  onRetry,
  onRepair,
  onRefresh,
}: {
  readiness: GitWorktreeReadiness | null;
  error: string | null;
  pending: boolean;
  readOnly?: boolean;
  onRetry(): void;
  onRepair(): void;
  onRefresh(): void;
}) {
  if (!error && (!readiness || readiness.phase === "ready")) return null;
  const retry =
    readiness &&
    (readiness.phase === "blocked" || readiness.phase === "interrupted") &&
    readiness.reason !== "carry-failed";
  const repair = readiness?.phase === "missing-checkout";
  return (
    <div
      role="status"
      data-testid="worktree-setup-status"
      data-phase={readiness?.phase ?? "error"}
      className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border bg-accent px-3 py-2 text-ui-caption text-foreground"
    >
      <span>
        {error ??
          (readiness
            ? EXPLANATIONS[readiness.reason]
            : "Worktree readiness could not be verified.")}
      </span>
      {!readOnly && retry ? (
        <Button size="xs" variant="outline" disabled={pending} onClick={onRetry}>
          Retry setup
        </Button>
      ) : null}
      {/* A missing checkout makes its workspace read-only (unavailable local directory); Repair is
          the way out, so it stays offered there (specs/worktrees.md). */}
      {repair ? (
        <Button size="xs" variant="outline" disabled={pending} onClick={onRepair}>
          Repair checkout
        </Button>
      ) : null}
      <Button size="xs" variant="ghost" disabled={pending} onClick={onRefresh}>
        Refresh
      </Button>
      <span className="text-foreground-subtle">
        Use the task queue to edit or remove submitted input.
      </span>
    </div>
  );
}

/**
 * A task worktree cleaned up by the archived worktree cleanup (specs/worktrees.md): its snapshot can
 * bring it back at the same path with its uncommitted changes.
 */
export function ParkedWorktreeBanner({
  parked,
  pending,
  error,
  onRestore,
}: {
  parked: GitWorktreeParkedCheckout;
  pending: boolean;
  error: string | null;
  onRestore(): void;
}) {
  const when = parked.parkedAt ? ` on ${new Date(parked.parkedAt).toLocaleDateString()}` : "";
  const why = parked.reason === "keep-limit" ? " because of the worktree limit" : parked.reason === "archived" ? " after its tasks were archived" : "";
  return (
    <div
      role="status"
      data-testid="worktree-parked-banner"
      className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border bg-accent px-3 py-2 text-ui-caption text-foreground"
    >
      <span>
        {error ?? `This worktree was cleaned up${why}${when}. Its changes were saved; restoring brings the checkout back on ${parked.branch} with them.`}
      </span>
      <Button size="xs" variant="outline" disabled={pending} onClick={onRestore} data-testid="worktree-parked-restore">
        Restore worktree
      </Button>
    </div>
  );
}

/** Reads the owning Host journal; this component owns no accepted input or setup process. */
export function WorktreeSetupStatus({
  workspacePath,
  workspaceIdentity,
  readOnly,
  onReady,
}: {
  workspacePath: string;
  workspaceIdentity?: string;
  readOnly?: boolean;
  onReady?(): void;
}) {
  const { gitService } = useServices();
  const confirm = useConfirmDialog();
  const markLocalWorkspaceAvailable = useOptionalTabStore((tabs) => tabs.markLocalWorkspaceAvailable);
  const [state, setState] = useState<{
    readiness: GitWorktreeReadiness | null;
    error: string | null;
    pending: boolean;
  }>({ readiness: null, error: null, pending: false });
  const [parked, setParked] = useState<{ checkout: GitWorktreeParkedCheckout | null; pending: boolean; error: string | null }>({ checkout: null, pending: false, error: null });
  const owner = useRef(0);
  const priorPhase = useRef<GitWorktreeReadiness["phase"] | null>(null);
  const onReadyRef = useRef(onReady);
  onReadyRef.current = onReady;
  const localManagedShape =
    !workspaceIdentity?.trim() &&
    /[\\/][a-f0-9]{16}[\\/][A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u.test(workspacePath);
  const refresh = useCallback(async () => {
    if (!localManagedShape) return;
    const generation = owner.current;
    try {
      const readiness = await gitService.getWorktreeReadiness({ workspacePath });
      if (owner.current !== generation) return;
      const changedToReady = readiness?.phase === "ready" && priorPhase.current !== "ready";
      priorPhase.current = readiness?.phase ?? null;
      setState({ readiness, error: null, pending: false });
      if (changedToReady) onReadyRef.current?.();
    } catch (error) {
      if (owner.current === generation)
        setState((previous) => ({ ...previous, error: getErrorMessage(error), pending: false }));
    }
  }, [gitService, localManagedShape, workspacePath]);
  // Archived worktree cleanup (specs/worktrees.md): opening the task counts as use, and a cleaned-up
  // worktree offers its restore here.
  useEffect(() => {
    if (!localManagedShape) return;
    let current = true;
    setParked({ checkout: null, pending: false, error: null });
    if (!readOnly) void gitService.noteWorktreeUse?.({ workspacePath, event: "opened" }).catch(() => undefined);
    void gitService.getParkedWorktree?.({ workspacePath }).then(
      (checkout) => {
        if (current) setParked({ checkout, pending: false, error: null });
      },
      () => undefined,
    );
    return () => {
      current = false;
    };
  }, [gitService, localManagedShape, readOnly, workspacePath]);
  const restoreParked = async () => {
    const checkout = parked.checkout;
    if (!checkout) return;
    setParked((previous) => ({ ...previous, pending: true, error: null }));
    try {
      await gitService.restoreParkedWorktree({ workspacePath: checkout.parentWorkspacePath, recoveryId: checkout.recoveryId, confirm: true });
      markLocalWorkspaceAvailable(workspacePath);
      setParked({ checkout: null, pending: false, error: null });
      void refresh();
    } catch (error) {
      setParked((previous) => ({ ...previous, pending: false, error: getErrorMessage(error) }));
    }
  };
  useEffect(() => {
    owner.current += 1;
    priorPhase.current = null;
    setState({ readiness: null, error: null, pending: false });
    void refresh();
    return () => {
      owner.current += 1;
    };
  }, [refresh]);
  useEffect(() => {
    if (!state.readiness || !["setup", "creating", "copying"].includes(state.readiness.phase))
      return;
    const timer = setTimeout(() => void refresh(), 1000);
    return () => clearTimeout(timer);
  }, [refresh, state.readiness]);
  const run = async (repair: boolean) => {
    const readiness = state.readiness;
    // Repair is the one action a read-only (folder missing) workspace keeps.
    if (!readiness || (readOnly && !(repair && readiness.phase === "missing-checkout"))) return;
    const generation = owner.current;
    if (
      repair &&
      !(await confirm({
        title: "Repair missing checkout?",
        description:
          "Restore committed files on the original branch at its verified head. Files lost outside Git cannot be recovered. Task history and submitted input stay with this workspace.",
        confirmLabel: "Restore committed files",
      }))
    )
      return;
    if (owner.current !== generation) return;
    setState((previous) => ({ ...previous, pending: true, error: null }));
    try {
      const request = { workspacePath, expectedGeneration: readiness.generation };
      if (repair) {
        await gitService.repairWorktreeCheckout({ ...request, confirmCommittedFilesOnly: true });
        // The folder is back: its workspace tab is no longer an unavailable local directory.
        markLocalWorkspaceAvailable(workspacePath);
      } else await gitService.retryWorktreeSetup(request);
      if (owner.current === generation) await refresh();
    } catch (error) {
      if (owner.current === generation)
        setState((previous) => ({ ...previous, pending: false, error: getErrorMessage(error) }));
    }
  };
  if (localManagedShape && parked.checkout) {
    return <ParkedWorktreeBanner parked={parked.checkout} pending={parked.pending} error={parked.error} onRestore={() => void restoreParked()} />;
  }
  return localManagedShape ? (
    <WorktreeSetupStatusView
      {...state}
      readOnly={readOnly}
      onRetry={() => void run(false)}
      onRepair={() => void run(true)}
      onRefresh={() => void refresh()}
    />
  ) : null;
}
