// Settings → Privacy & network → Approvals: Touch ID for high-risk approvals
// (specs/tool-approvals.md, "Touch ID for high-risk approvals"). Desktop only.
import { TID_SETTINGS_HIGH_RISK_VERIFICATION_SWITCH } from "@orvlet/shared";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";
import { SettingsSubsection, SwitchRow } from "@/settings/SettingsFormRows.js";

export function ApprovalVerificationSettingsGroup() {
  const { intl } = useOrvletIntl();
  const t = (id: string) => intl.formatMessage({ id });
  const platform = useOptionalPlatform();
  const { settings, update } = useSettings();
  if (typeof platform?.confirmHighRiskApproval !== "function") return null;
  return (
    <SettingsSubsection
      title={t("settings.security.approvalsGroup")}
      description={t("settings.security.approvalsGroupDescription")}
    >
      <SwitchRow
        label={t("settings.security.requireUserVerification")}
        description={t("settings.security.requireUserVerificationDescription")}
        checked={settings?.requireUserVerificationForHighRiskApprovals === true}
        testId={TID_SETTINGS_HIGH_RISK_VERIFICATION_SWITCH}
        onChange={(checked) =>
          update({ requireUserVerificationForHighRiskApprovals: checked }).catch(
            (error: unknown) =>
              logger.warn("[approval-verification] could not save the setting", error),
          )
        }
      />
    </SettingsSubsection>
  );
}
