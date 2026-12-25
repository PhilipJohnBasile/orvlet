// specs/settings-structure.md, "Settings file could not be read": a persistent, plain notice on every
// Settings page while the Local Host cannot read setting.json. It never resets, repairs or writes the file.
import { TriangleAlert } from "lucide-react";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert.js";
import { Button } from "@/components/ui/button.js";
import { toast } from "@/components/ui/toast.js";
import { useSettingsFileStatus, type SettingsFileStatusState } from "@/hooks/useSettingService.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { getErrorMessage } from "@/lib/errorMessage.js";
import { logger } from "@/logger.js";

type RevealFile = (path: string) => Promise<{ success: boolean; error?: string }>;

export function SettingsFileUnreadableBanner() {
  const state = useSettingsFileStatus();
  const platform = useOptionalPlatform();
  const reveal = typeof platform?.openInFileManager === "function" ? platform.openInFileManager.bind(platform) : undefined;
  return <SettingsFileUnreadableNotice state={state} revealFile={reveal} />;
}

/** The banner itself, driven by a status state; renders nothing unless the file is unreadable. */
export function SettingsFileUnreadableNotice({
  state,
  revealFile,
}: {
  state: SettingsFileStatusState;
  revealFile?: RevealFile;
}) {
  const { intl } = useOrvletIntl();
  const t = (id: string, values?: Record<string, string>) => intl.formatMessage({ id }, values);
  const { status, retrying, retryFailed, retry } = state;
  if (!status?.unreadable) return null;

  const showFile = async () => {
    if (!revealFile) return;
    try {
      const result = await revealFile(status.filePath);
      if (!result.success) {
        toast(t("settingsTrust.unreadable.showFileFailed", { message: result.error ?? "unknown error" }), { variant: "warning" });
      }
    } catch (error) {
      logger.warn("[settings] showing the settings file failed", { error: getErrorMessage(error) });
      toast(t("settingsTrust.unreadable.showFileFailed", { message: getErrorMessage(error) }), { variant: "warning" });
    }
  };

  return (
    <Alert variant="warning" data-testid="settings-file-unreadable-banner" className="px-3 py-2.5">
      <TriangleAlert aria-hidden="true" />
      <AlertTitle className="text-ui-base">{t("settingsTrust.unreadable.title")}</AlertTitle>
      <AlertDescription className="space-y-1.5 text-ui-sm">
        <p>{t("settingsTrust.unreadable.body")}</p>
        <p className="break-all font-mono text-ui-xs">{t("settingsTrust.unreadable.file", { path: status.filePath })}</p>
        {status.backupPath ? (
          <p className="break-all font-mono text-ui-xs">{t("settingsTrust.unreadable.copy", { path: status.backupPath })}</p>
        ) : null}
        {retryFailed && !retrying ? (
          <p data-testid="settings-file-unreadable-still">{t("settingsTrust.unreadable.stillUnreadable")}</p>
        ) : null}
        <div className="flex flex-wrap gap-2 pt-1" data-settings-file-actions=""
          onMouseDown={(event) => event.preventDefault()}>
          {revealFile ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              data-testid="settings-file-unreadable-show"
              onClick={(event) => {
                // Move blur to the protected action before Finder takes window focus.
                event.currentTarget.focus({ preventScroll: true });
                void showFile();
              }}
            >
              {t("settingsTrust.unreadable.showFile")}
            </Button>
          ) : null}
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={retrying}
            data-testid="settings-file-unreadable-retry"
            onClick={() => void retry()}
          >
            {retrying ? t("settingsTrust.unreadable.retrying") : t("settingsTrust.unreadable.retry")}
          </Button>
        </div>
      </AlertDescription>
    </Alert>
  );
}
