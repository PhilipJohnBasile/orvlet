// Settings → Coding agents → Herd socket API (specs/herd.md, "Socket API"): off by default. With it on,
// scripts and agents that hold the private token can list, read, prompt and wait for this window's
// terminal agents over a local socket. The herdr-compatible reports option (specs/herd.md,
// "herdr-compatible reports") is available only while the socket is on.
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { SwitchRow } from "@/settings/SettingsFormRows.js";

export function HerdSocketApiRow() {
  const { intl } = useOrvletIntl();
  const { settings, update } = useSettings();
  const socketOn = settings?.herdSocketApi === true;
  return (
    <>
      <SwitchRow
        label={intl.formatMessage({ id: "settings.codingAgents.herdSocket" })}
        description={intl.formatMessage({ id: "settings.codingAgents.herdSocketDescription" })}
        checked={socketOn}
        testId="settings-herd-socket-api"
        onChange={(enabled) => void update({ herdSocketApi: enabled })}
      />
      <SwitchRow
        label={intl.formatMessage({ id: "settings.codingAgents.herdrReports" })}
        description={intl.formatMessage({ id: "settings.codingAgents.herdrReportsDescription" })}
        checked={socketOn && settings?.herdSocketHerdrReports === true}
        disabled={!socketOn}
        testId="settings-herd-herdr-reports"
        onChange={(enabled) => void update({ herdSocketHerdrReports: enabled })}
      />
    </>
  );
}
