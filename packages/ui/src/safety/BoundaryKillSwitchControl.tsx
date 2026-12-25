// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Confirmed one-click Atomic Kill Switch button, AlertDialog, and execution receipt panel
 * for BoundaryListCard (specs/agent-boundary-list-contract.md, ledger row #3284).
 */
import { useState } from "react";
import { OctagonAlert } from "lucide-react";
import type { AgentBoundaryListContract } from "@orvlet/shared/boundary-list-contract";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog.js";
import { Button } from "@/components/ui/button.js";

export interface BoundaryKillSwitchUiError {
  readonly kind: string;
  readonly targetId: string;
  readonly message: string;
}

export interface BoundaryKillSwitchUiReport {
  readonly status: "completed" | "partial" | "noop";
  readonly triggeredAt: string;
  readonly workspaceKey: string;
  readonly abortedTurnIds: readonly string[];
  readonly pausedScheduleIds: readonly string[];
  readonly cancelledAutomationRunIds?: readonly string[];
  readonly errors: readonly BoundaryKillSwitchUiError[];
}

export function BoundaryKillSwitchTrigger({
  contract,
  activeTurnCount,
  activeScheduleCount,
  pending,
  onConfirm,
}: {
  contract: AgentBoundaryListContract;
  activeTurnCount: number;
  activeScheduleCount: number;
  pending: boolean;
  onConfirm: () => Promise<void>;
}) {
  const [open, setOpen] = useState(false);

  return (
    <AlertDialog open={open} onOpenChange={setOpen}>
      <AlertDialogTrigger asChild>
        <Button
          type="button"
          variant="destructive"
          size="sm"
          disabled={pending}
          data-testid="boundary-kill-switch-trigger"
        >
          <OctagonAlert className="size-3.5" aria-hidden="true" />
          Kill switch
        </Button>
      </AlertDialogTrigger>
      <AlertDialogContent data-testid="boundary-kill-switch-dialog">
        <AlertDialogHeader>
          <AlertDialogTitle>Stop running turns and pause schedules?</AlertDialogTitle>
          <AlertDialogDescription>
            This atomic kill switch aborts {activeTurnCount} active turn
            {activeTurnCount === 1 ? "" : "s"} and pauses {activeScheduleCount} active scheduled
            trigger{activeScheduleCount === 1 ? "" : "s"} and requests cancellation of active runner jobs for workspace {contract.workspaceKey}.
            Transcripts and saved files remain intact.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel data-testid="boundary-kill-switch-cancel">Cancel</AlertDialogCancel>
          <AlertDialogAction
            variant="destructive"
            disabled={pending}
            data-testid="boundary-kill-switch-confirm"
            onClick={(event) => {
              event.preventDefault();
              void onConfirm().then(() => setOpen(false));
            }}
          >
            {pending ? "Stopping…" : "Confirm kill switch"}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

export function BoundaryKillSwitchResultBanner({
  report,
  error,
}: {
  report: BoundaryKillSwitchUiReport | null;
  error: string | null;
}) {
  return (
    <>
      {error ? (
        <p data-testid="boundary-kill-switch-error" className="text-ui-sm text-destructive">
          Kill switch failed: {error}
        </p>
      ) : null}
      {report ? (
        <div
          data-testid="boundary-kill-switch-result"
          className="flex flex-col gap-1 rounded-lg border border-border bg-surface p-3 text-ui-sm"
        >
          <span className="font-medium text-foreground">
            Kill switch {report.status}: aborted {report.abortedTurnIds.length} turn
            {report.abortedTurnIds.length === 1 ? "" : "s"}, paused{" "}
            {report.pausedScheduleIds.length} schedule
            {report.pausedScheduleIds.length === 1 ? "" : "s"}.
          </span>
          {Boolean(report.cancelledAutomationRunIds?.length) && (
            <span className="break-all text-ui-sm">Cancellation requested for {report.cancelledAutomationRunIds?.join(", ")}.</span>
          )}
          {report.errors.length > 0 ? (
            <ul className="flex flex-col gap-0.5 text-ui-xs text-destructive">
              {report.errors.map((err) => (
                <li key={`${err.kind}:${err.targetId}`}>
                  {err.kind} ({err.targetId}): {err.message}
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}
    </>
  );
}
