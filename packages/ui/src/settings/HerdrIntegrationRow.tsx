// Settings → Coding agents → Show herdr agents (specs/herdr-integration.md): off by default. With it on,
// the Agent Manager lists agents in the user's running herdr sessions; Orvlet never installs or starts
// herdr.
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { SwitchRow } from "@/settings/SettingsFormRows.js";

export function HerdrIntegrationRow() {
  const { intl } = useOrvletIntl();
  const { settings, update } = useSettings();
  return (
    <SwitchRow
      label={intl.formatMessage({ id: "settings.codingAgents.herdr" })}
      description={intl.formatMessage({ id: "settings.codingAgents.herdrDescription" })}
      checked={settings?.herdrIntegration === true}
      testId="settings-herdr-integration"
      onChange={(enabled) => void update({ herdrIntegration: enabled })}
    />
  );
}
