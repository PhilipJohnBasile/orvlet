import { useCallback, useEffect, useRef, useState } from "react";
import type { GitWorktreeEntry, GitWorktreeParkingCaptureSummary, GitWorktreeParkingListResult } from "@orvlet/shared";
import { useConfirmDialog } from "@/hooks/useConfirmDialog.js";
import { useServices } from "@/hooks/useServices.js";
import { useOptionalBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { getErrorMessage } from "@/lib/errorMessage.js";
import { reportWorktreeFolderTrust, reportWorktreeSetup } from "./worktreeEnvironmentFeedback.js";
import { requestOpenWorktreeTask } from "./worktreeTaskEvents.js";

/** Presentation state only; the owning Host admits, persists and verifies every operation. */
export function useWorktreeParking(params: {
  workspacePath: string;
  workspaceIdentity?: string;
  onChanged?: () => void;
}) {
  const { gitService } = useServices();
  const confirm = useConfirmDialog();
  const environmentService = useOptionalBaseWorkspaceServices()?.environmentService ?? null;
  const { workspacePath, workspaceIdentity, onChanged } = params;
  const identity = workspaceIdentity?.trim() || workspacePath;
  const targetRef = useRef({ workspacePath, identity, gitService });
  if (targetRef.current.workspacePath !== workspacePath || targetRef.current.identity !== identity || targetRef.current.gitService !== gitService) {
    targetRef.current = { workspacePath, identity, gitService };
  }
  const target = targetRef.current;
  const mounted = useRef(true);
  const busyRef = useRef<object | null>(null);
  const listSequence = useRef(0);
  const [state, setState] = useState<{
    target: object; data: GitWorktreeParkingListResult | null; loading: boolean;
    busy: string | null; error: string | null; message: string | null;
  }>({ target, data: null, loading: false, busy: null, error: null, message: null });
  const current = useCallback(() => mounted.current && targetRef.current === target, [target]);
  const request = { workspacePath, ...(workspaceIdentity?.trim() ? { workspaceIdentity: workspaceIdentity.trim() } : {}) };

  const refresh = useCallback(async () => {
    if (!current()) return;
    const sequence = ++listSequence.current;
    setState((previous) => ({ ...previous, loading: true }));
    try {
      const data = await gitService.listWorktreeParkingCaptures({ workspacePath, ...(workspaceIdentity?.trim() ? { workspaceIdentity: workspaceIdentity.trim() } : {}) });
      if (current() && sequence === listSequence.current) setState((previous) => ({ ...previous, data, loading: false }));
    } catch (error) {
      if (current() && sequence === listSequence.current) setState((previous) => ({ ...previous, error: getErrorMessage(error), loading: false }));
    }
  }, [current, gitService, workspaceIdentity, workspacePath]);

  useEffect(() => {
    mounted.current = true;
    busyRef.current = null;
    setState({ target, data: null, loading: false, busy: null, error: null, message: null });
    void refresh();
    return () => { mounted.current = false; listSequence.current += 1; };
  }, [refresh, target]);

  const run = async (key: string, description: string, operation: () => Promise<string>) => {
    if (!current() || busyRef.current === target) return;
    busyRef.current = target;
    setState((previous) => ({ ...previous, busy: key, error: null, message: null }));
    try {
      const confirmLabel = key.startsWith("park:") ? "Park checkout" : key.startsWith("restore:") ? "Restore checkout" : key.startsWith("capture:") ? "Save recovery copy" : key.startsWith("verify:") ? "Verify recovery" : "Recover copy";
      const approved = await confirm({ title: `${confirmLabel}?`, description, confirmLabel, testId: "git-worktree-recovery-confirm" });
      if (!approved || !current()) return;
      const message = await operation();
      if (!current()) return;
      setState((previous) => ({ ...previous, message }));
      onChanged?.();
      await refresh();
    } catch (error) {
      if (current()) {
        setState((previous) => ({ ...previous, error: getErrorMessage(error) }));
        await refresh();
      }
    } finally {
      if (current()) {
        busyRef.current = null;
        setState((previous) => ({ ...previous, busy: null }));
      }
    }
  };

  const capture = async (entry: GitWorktreeEntry) => {
    if (!entry.isManaged || entry.isMain || entry.locked || entry.prunable || !entry.metadata || workspaceIdentity?.trim()) return;
    await run(`capture:${entry.path}`, `Save recoverable work from ${entry.path}? The original checkout and branch are retained. This does not reclaim disk space.`, async () => {
      await gitService.prepareWorktreeParking({ ...request, worktreePath: entry.path, confirm: true });
      return `Saved recovery copy. Original checkout retained: ${entry.path}`;
    });
  };
  const park = async (entry: GitWorktreeEntry) => {
    if (!entry.isManaged || entry.isMain || entry.locked || entry.prunable || !entry.metadata || workspaceIdentity?.trim()) return;
    await run(`park:${entry.path}`, `Park ${entry.path}? After a complete verified recovery capture and idle checks, its checkout files are removed to reclaim space. The branch, task, transcript and recovery copy remain. Active or unsupported data blocks parking. Restore returns to this same task, branch and path.`, async () => {
      await gitService.parkWorktreeCheckout({ ...request, worktreePath: entry.path, confirm: true });
      return `Checkout parked. Branch, task and verified recovery retained: ${entry.path}`;
    });
  };
  const restore = async (capture: GitWorktreeParkingCaptureSummary) => {
    if (workspaceIdentity?.trim()) return;
    await run(`restore:${capture.recoveryId}`, `Restore ${capture.branch} to its original task and checkout path ${capture.sourceWorktreePath}? Changed branches, occupied paths or incomplete restored data are refused and retained. Setup requires the existing folder and content trust checks.`, async () => {
      const result = await gitService.restoreParkedWorktree({ ...request, recoveryId: capture.recoveryId, confirm: true });
      if (current()) {
        reportWorktreeFolderTrust(result.checkout);
        reportWorktreeSetup(result.checkout, environmentService);
        requestOpenWorktreeTask({ worktreePath: result.checkout.worktreePath });
      }
      return `Restored original checkout: ${result.checkout.worktreePath}`;
    });
  };
  const recover = async (capture: GitWorktreeParkingCaptureSummary) => {
    if (workspaceIdentity?.trim()) return;
    const incomplete = capture.state === "incomplete";
    const description = incomplete
      ? `Verify the preserved recovery for ${capture.branch}${capture.recoveredWorktreePath ? ` at ${capture.recoveredWorktreePath}` : ""}? A fully restored checkout can finish setup after verification. Partial or changed contents are refused and retained; saved changes are not applied again. The original checkout and recovery copy are retained.`
      : `Recover ${capture.branch} from ${capture.sourceWorktreePath} into a new managed checkout? The original checkout and recovery copy are retained.`;
    await run(`${incomplete ? "verify" : "recover"}:${capture.recoveryId}`, description, async () => {
      const result = await gitService.recoverWorktreeParking({ ...request, recoveryId: capture.recoveryId, confirm: true });
      if (current() && !workspaceIdentity?.trim()) {
        reportWorktreeFolderTrust(result.checkout);
        reportWorktreeSetup(result.checkout, environmentService);
        requestOpenWorktreeTask({ worktreePath: result.checkout.worktreePath });
      }
      return `Recovered copy: ${result.checkout.worktreePath}. Original checkout retained: ${capture.sourceWorktreePath}`;
    });
  };
  const visible = state.target === target ? state : { data: null, loading: true, busy: null, error: null, message: null };
  return { ...visible, canMutate: !workspaceIdentity?.trim(), refresh, capture, recover, park, restore };
}
