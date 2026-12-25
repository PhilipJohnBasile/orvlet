// Settings → Diagnostics → System Doctor (row 2676, specs/doctor-repairs.md): runs the same local
// checks as `/doctor`, shows the report, and lets the chosen model propose repairs from the Host's
// closed catalog. Nothing changes until the user applies a proposal, and every applied repair can be
// undone from the journal.
import { PlayIcon, RefreshCwIcon } from "lucide-react";
import { summarizeDoctorReport } from "@orvlet/shared/session-diagnostics";
import { Button } from "@/components/ui/button.js";
import { useDoctorReport } from "@/hooks/useDoctorReport.js";
import { DoctorRepairsPanel } from "@/session-diagnostics/DoctorRepairsPanel.js";
import { DoctorReportList } from "@/session-diagnostics/DoctorReportList.js";
import { SettingsSubsection } from "@/settings/SettingsFormRows.js";

export function SystemDoctorPanel({
  workspacePath,
  workspaceIdentity,
}: {
  workspacePath: string;
  workspaceIdentity?: string;
}) {
  const { state, run } = useDoctorReport({
    workspacePath,
    ...(workspaceIdentity ? { workspaceIdentity } : {}),
    enabled: false,
  });
  const report = state.status === "done" ? state.report : state.status === "running" ? state.previous : undefined;
  const running = state.status === "running";

  return (
    <SettingsSubsection
      title="System Doctor"
      description="Checks this setup on this computer and names a fix for each problem. Nothing is uploaded; the provider check asks each provider for its model list, as Fetch models does."
    >
      <div className="space-y-3" data-testid="settings-system-doctor">
        <div className="flex items-center justify-between gap-3">
          <p className="text-ui-sm text-foreground-subtle" role="status" data-doctor-summary="">
            {running
              ? "Running checks…"
              : state.status === "done"
                ? summarizeDoctorReport(state.report)
                : state.status === "unavailable"
                  ? "This workspace's host cannot run these checks."
                  : "Not run yet."
            }
          </p>
          <Button
            type="button"
            variant="outline"
            size="lg"
            disabled={running || state.status === "unavailable"}
            data-testid="settings-system-doctor-run"
            onClick={() => void run()}
          >
            {running ? (
              <RefreshCwIcon className="size-4 animate-spin" aria-hidden="true" />
            ) : report ? (
              <RefreshCwIcon className="size-4" aria-hidden="true" />
            ) : (
              <PlayIcon className="size-4" aria-hidden="true" />
            )}
            {report ? "Run again" : "Run checks"}
          </Button>
        </div>
        {state.status === "failed" ? (
          <p className="text-ui-base text-destructive" role="alert">
            The checks could not run: {state.message}
          </p>
        ) : null}
        {report ? <DoctorReportList report={report} /> : null}
        {report ? (
          <DoctorRepairsPanel
            workspacePath={workspacePath}
            {...(workspaceIdentity ? { workspaceIdentity } : {})}
            onChanged={() => void run()}
          />
        ) : null}
      </div>
    </SettingsSubsection>
  );
}
