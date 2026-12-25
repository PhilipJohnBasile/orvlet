import { ActivityIcon, DownloadIcon, FolderOpen, InfoIcon } from "lucide-react";
import {
  DesktopCommandIds,
  TID_SETTINGS_DIAGNOSTICS_ABOUT,
  TID_SETTINGS_DIAGNOSTICS_EXPORT_LOGS,
  TID_SETTINGS_DIAGNOSTICS_LOG_FOLDER,
  TID_SETTINGS_DIAGNOSTICS_RESOURCE_MANAGER,
  type IPlatformService,
} from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { runExportLogsAction } from "@/lib/exportLogsAction.js";
import { joinHostPath, revealFolder, resolveDataRootPath } from "@/settings/DataStorageSection.js";
import { SettingsSubsection } from "@/settings/SettingsFormRows.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";
import {
  PerformanceTraceSettings,
  type PerformanceTracePlatform,
} from "@/settings/PerformanceTraceSettings.js";
import { CardRefusalsSettings } from "@/settings/CardRefusalsSettings.js";
import { TaskProcessMonitorCard } from "@/settings/TaskProcessMonitorCard.js";
import { SystemDoctorPanel } from "@/settings/SystemDoctorPanel.js";
import { TraceSummaryPanel } from "@/settings/TraceSummaryPanel.js";
import { OtlpExportSettings } from "@/settings/OtlpExportSettings.js";

/**
 * Local diagnostics. Every action reuses an existing platform operation; exported logs stay on this
 * computer until the user shares them. The optional OpenTelemetry section contacts only a receiver
 * the user saved, and only after an explicit Test or Send diagnostics now.
 */
export function DiagnosticsSection({
  dataBaseDir,
  defaultHomeDir,
  hostPlatform,
  platform,
  workspacePath,
  workspaceIdentity,
}: {
  dataBaseDir: string;
  defaultHomeDir: string;
  hostPlatform: string;
  platform: Pick<IPlatformService, "exportLogs" | "openInFileManager" | "executeDesktopCommand"> &
    PerformanceTracePlatform;
  /** The active project's workspace, for the System Doctor's local checks (row 2676). */
  workspacePath?: string;
  workspaceIdentity?: string;
}) {
  const { intl } = useOrvletIntl();
  const t = (id: string) => intl.formatMessage({ id });
  const dataRootPath = resolveDataRootPath({ dataBaseDir, defaultHomeDir, hostPlatform });
  const logFolderPath = dataRootPath ? joinHostPath(hostPlatform, dataRootPath, "v2", "logs") : "";

  return (
    <div className="space-y-8">
      <SystemDoctorPanel workspacePath={workspacePath ?? ""} {...(workspaceIdentity ? { workspaceIdentity } : {})} />
      <TaskProcessMonitorCard />
      <PerformanceTraceSettings platform={platform} />
      <SettingsSubsection
        title={t("settings.diagnostics.logsGroup")}
        description={t("settings.diagnostics.logsGroupDescription")}
      >
        <SettingsRow
          label={t("titleBar.menu.help.exportLogs")}
          description={t("settings.diagnostics.exportLogsDescription")}
          control={
            <Button
              type="button"
              size="lg"
              variant="outline"
              data-testid={TID_SETTINGS_DIAGNOSTICS_EXPORT_LOGS}
              onClick={() => void runExportLogsAction(platform, intl)}
            >
              <DownloadIcon className="size-4" />
              {t("settings.diagnostics.exportLogsAction")}
            </Button>
          }
        />
        <SettingsRow
          label={t("settings.diagnostics.logFolder")}
          description={
            <span className="break-all font-mono text-ui-sm">
              {logFolderPath || t("settings.dataStorage.dataFolderUnknown")}
            </span>
          }
          control={
            logFolderPath ? (
              <Button
                type="button"
                size="lg"
                variant="outline"
                data-testid={TID_SETTINGS_DIAGNOSTICS_LOG_FOLDER}
                onClick={() => void revealFolder(platform, intl, logFolderPath)}
              >
                <FolderOpen className="size-4" />
                {t("settings.showInFinder")}
              </Button>
            ) : null
          }
        />
      </SettingsSubsection>

      <TraceSummaryPanel />

      <OtlpExportSettings />

      <CardRefusalsSettings />

      <SettingsSubsection title={t("settings.diagnostics.appGroup")}>
        <SettingsRow
          label={t("titleBar.menu.help.resourceManager")}
          description={t("settings.diagnostics.resourceManagerDescription")}
          control={
            <Button
              type="button"
              size="lg"
              variant="outline"
              data-testid={TID_SETTINGS_DIAGNOSTICS_RESOURCE_MANAGER}
              onClick={() =>
                void platform.executeDesktopCommand(DesktopCommandIds.OpenResourceManager)
              }
            >
              <ActivityIcon className="size-4" />
              {t("settings.diagnostics.openAction")}
            </Button>
          }
        />
        <SettingsRow
          label={t("settings.diagnostics.versions")}
          description={t("settings.diagnostics.versionsDescription")}
          control={
            <Button
              type="button"
              size="lg"
              variant="outline"
              data-testid={TID_SETTINGS_DIAGNOSTICS_ABOUT}
              onClick={() => void platform.executeDesktopCommand(DesktopCommandIds.ShowAbout)}
            >
              <InfoIcon className="size-4" />
              {t("settings.diagnostics.aboutAction")}
            </Button>
          }
        />
      </SettingsSubsection>
    </div>
  );
}
