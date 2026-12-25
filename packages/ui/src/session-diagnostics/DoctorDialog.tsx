import { Loader2Icon, RefreshCwIcon } from "lucide-react";
import { summarizeDoctorReport } from "@orvlet/shared/session-diagnostics";
import { Button } from "@/components/ui/button.js";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog.js";
import { useDoctorReport } from "@/hooks/useDoctorReport.js";
import { DoctorRepairsPanel } from "@/session-diagnostics/DoctorRepairsPanel.js";
import { DoctorReportList } from "@/session-diagnostics/DoctorReportList.js";

/**
 * `/doctor` (specs/context-and-doctor.md): local checks of this setup with a fix for each problem.
 * Runs on the Host that runs this workspace's agent; nothing is uploaded.
 */
export function DoctorDialog({
  open,
  onOpenChange,
  workspacePath,
  workspaceIdentity,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  workspacePath: string;
  workspaceIdentity?: string;
}) {
  const { state, run } = useDoctorReport({
    workspacePath,
    ...(workspaceIdentity ? { workspaceIdentity } : {}),
    enabled: open,
  });
  const report = state.status === "done" ? state.report : state.status === "running" ? state.previous : undefined;
  const running = state.status === "running";

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-2xl" data-doctor-dialog="">
        <DialogHeader>
          <DialogTitle>Doctor</DialogTitle>
          <DialogDescription>
            Checks of this setup, run on this computer. Nothing is uploaded; the provider check asks each
            provider for its model list, as Fetch models does.
          </DialogDescription>
        </DialogHeader>
        <div className="flex items-center justify-between gap-3">
          <p className="text-ui-sm text-foreground-subtle" role="status" data-doctor-summary="">
            {running
              ? "Running checks…"
              : state.status === "done"
                ? summarizeDoctorReport(state.report)
                : state.status === "unavailable"
                  ? "This workspace's host cannot run these checks."
                  : ""}
          </p>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={running || state.status === "unavailable"}
            data-doctor-rerun=""
            onClick={() => void run()}
          >
            {running ? (
              <Loader2Icon data-icon="inline-start" className="animate-spin" aria-hidden="true" />
            ) : (
              <RefreshCwIcon data-icon="inline-start" aria-hidden="true" />
            )}
            Run again
          </Button>
        </div>
        {state.status === "failed" ? (
          <p className="text-ui-base text-destructive" role="alert">
            The checks could not run: {state.message}
          </p>
        ) : null}
        {report ? (
          <div className="max-h-[60vh] overflow-y-auto">
            <DoctorReportList report={report} />
          </div>
        ) : null}
        {report ? (
          <DoctorRepairsPanel
            workspacePath={workspacePath}
            {...(workspaceIdentity ? { workspaceIdentity } : {})}
            onChanged={() => void run()}
          />
        ) : null}
      </DialogContent>
    </Dialog>
  );
}
