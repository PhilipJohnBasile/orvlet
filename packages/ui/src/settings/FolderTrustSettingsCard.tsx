// Settings → Hooks: folder trust of the active project (specs/tool-approvals.md, "Folder trust").
import { useState } from "react";
import { TID_SETTINGS_FOLDER_TRUST_TOGGLE } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { useFolderTrust } from "@/hooks/useFolderTrust.js";
import { useOptionalSettingsSnapshot } from "@/hooks/useSettingService.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";
import { SettingsSubsection } from "@/settings/SettingsFormRows.js";

export function FolderTrustSettingsCard({
  workspacePath,
  workspaceIdentity,
}: {
  workspacePath?: string | null;
  workspaceIdentity?: string | null;
}) {
  const { intl } = useOrvletIntl();
  const t = (id: string, values?: Record<string, string>) => intl.formatMessage({ id }, values);
  const settings = useOptionalSettingsSnapshot();
  const { view, unavailable, decide } = useFolderTrust({ workspacePath, workspaceIdentity }, settings);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!workspacePath || unavailable || !view?.key) return null;

  const trusted = view.state === "trusted";
  const stateText = view.error
    ? t("settings.trust.stateUnreadable")
    : trusted
      ? t("settings.trust.stateTrusted")
      : view.state === "untrusted"
        ? t("settings.trust.stateUntrusted")
        : t("settings.trust.stateUndecided");

  return (
    // Nested under the stacked "Hooks" section heading (h2), so this is its sub-heading.
    <SettingsSubsection
      level="h3"
      title={t("settings.trust.cardTitle")}
      description={t("settings.trust.cardDescription")}
    >
      <SettingsRow
        label={view.key}
        description={error ?? stateText}
        control={
          <Button
            variant="outline"
            size="lg"
            disabled={busy || Boolean(view.error)}
            data-testid={TID_SETTINGS_FOLDER_TRUST_TOGGLE}
            onClick={() => {
              setBusy(true);
              setError(null);
              decide(trusted ? "untrusted" : "trusted", "settings")
                .catch((cause: unknown) => {
                  logger.warn("[folder-trust] could not change folder trust", cause);
                  setError(t("settings.trust.saveFailed"));
                })
                .finally(() => setBusy(false));
            }}
          >
            {trusted ? t("settings.trust.stopTrusting") : t("settings.trust.trustFolder")}
          </Button>
        }
      />
    </SettingsSubsection>
  );
}
