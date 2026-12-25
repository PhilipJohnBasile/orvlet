// Settings → Insights (specs/task-history-insights.md, "Host and Settings"): a report about how you
// work, built on this Mac from the active local project's saved tasks. The model-written section
// appears only after Generate.
import { useCallback, useState } from "react";
import type { InsightsGenerated, InsightsReport } from "@orvlet/services";
import { useArtifactOpener } from "@/artifacts/ArtifactOpenerContext.js";
import { Button } from "@/components/ui/button.js";
import { toast } from "@/components/ui/toast.js";
import { useOptionalBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import { getErrorMessage } from "@/lib/errorMessage.js";
import { SettingsSubsection } from "@/settings/SettingsFormRows.js";
import { InsightsReportView } from "@/settings/InsightsReportView.js";
import { AuditLogSection } from "@/settings/AuditLogSection.js";
import type { WorkspaceTabState } from "@/store/tabStore.js";

export function InsightsSection({
  workspacePath,
  workspaceIdentity,
  workspaceTabs = [],
}: {
  workspacePath?: string | null;
  workspaceIdentity?: string | null;
  workspaceTabs?: readonly WorkspaceTabState[];
}) {
  const service = useOptionalBaseWorkspaceServices()?.insightsService ?? null;
  const platform = usePlatform();
  const opener = useArtifactOpener();
  const [report, setReport] = useState<{ reportId: string; report: InsightsReport } | null>(null);
  const [generated, setGenerated] = useState<InsightsGenerated | null>(null);
  const [busy, setBusy] = useState<"build" | "generate" | "save" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const local = Boolean(workspacePath) && !workspaceIdentity?.trim();

  const run = useCallback(async (kind: "build" | "generate" | "save", work: () => Promise<void>) => {
    setBusy(kind);
    setError(null);
    try {
      await work();
    } catch (reason) {
      setError(getErrorMessage(reason));
    } finally {
      setBusy(null);
    }
  }, []);

  if (!service) return null;
  if (!local || !workspacePath) {
    return (
      <SettingsSubsection title="Insights">
        <p className="text-ui-sm text-foreground-subtle">
          Open a local project to build its insights report. A remote project&apos;s history lives on its remote host.
        </p>
        <div className="mt-4 space-y-2" data-testid="insights-activity-log">
          <h3 className="text-ui-lg font-semibold text-foreground">Activity log</h3>
          <p className="text-ui-sm text-foreground-subtle">
            The tamper-evident record of what agents ran on the machines open in this window, with its coverage gaps.
          </p>
          <AuditLogSection workspaceTabs={workspaceTabs} />
        </div>
      </SettingsSubsection>
    );
  }
  return (
    <SettingsSubsection
      title="Insights"
      description="A report about how you work in this project, built on this Mac from your saved tasks. Nothing is uploaded; only Generate sends the aggregate numbers (never task text) to your chosen model."
    >
      <div className="space-y-4" data-testid="settings-insights">
        <div className="flex flex-wrap gap-2">
          <Button
            size="sm"
            disabled={busy !== null}
            data-testid="insights-build"
            onClick={() =>
              void run("build", async () => {
                setGenerated(null);
                setReport(await service.buildReport({ workspacePath }));
              })
            }
          >
            {busy === "build" ? "Building…" : report ? "Build again" : "Build report"}
          </Button>
          {report ? (
            <Button
              size="sm"
              variant="outline"
              disabled={busy !== null}
              data-testid="insights-generate"
              onClick={() => void run("generate", async () => setGenerated(await service.generate({ reportId: report.reportId })))}
            >
              {busy === "generate" ? "Generating…" : "Generate"}
            </Button>
          ) : null}
          {report ? (
            <Button
              size="sm"
              variant="ghost"
              disabled={busy !== null}
              data-testid="insights-save"
              onClick={() =>
                void run("save", async () => {
                  const { path } = await service.save({ reportId: report.reportId });
                  if (opener?.available) opener.open({ kind: "file", path, title: "Insights report" });
                  toast(`Saved ${path}`, {
                    actionLabel: "Show in Finder",
                    onAction: () => void platform.openInFileManager(path),
                  });
                })
              }
            >
              Save as HTML
            </Button>
          ) : null}
        </div>
        {error ? <p className="text-ui-sm text-destructive" data-testid="insights-error">{error}</p> : null}
        {report ? <InsightsReportView report={report.report} generated={generated} /> : null}
        <div className="space-y-2" data-testid="insights-activity-log">
          <h3 className="text-ui-lg font-semibold text-foreground">Activity log</h3>
          <p className="text-ui-sm text-foreground-subtle">
            The tamper-evident record of what agents ran on the machines open in this window, with its coverage gaps.
          </p>
          <AuditLogSection workspaceTabs={workspaceTabs} />
        </div>
      </div>
    </SettingsSubsection>
  );
}
