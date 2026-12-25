/**
 * Settings → Terminal → Terminal history (specs/terminal-replay-modes.md): whether a terminal's
 * recorded output (secrets removed, stored in the Orvlet data folder) is shown above a fresh shell
 * after the window closes or Orvlet restarts. On by default.
 */
import { useState } from "react";
import { useLocalSettingsUpdate, useOptionalSettingsSnapshot } from "@/hooks/useSettingService.js";
import { logger } from "@/logger.js";
import { SettingsSubsection, SwitchRow } from "@/settings/SettingsFormRows.js";

export function TerminalReplaySettingsGroup() {
  const settings = useOptionalSettingsSnapshot();
  const write = useLocalSettingsUpdate();
  const enabled = settings?.terminalReplayAfterRestart !== false;
  const [busy, setBusy] = useState(false);

  const update = async (next: boolean) => {
    setBusy(true);
    try {
      await write({ terminalReplayAfterRestart: next });
    } catch (error) {
      logger.warn("[TerminalReplaySettings] saving settings failed", error);
    } finally {
      setBusy(false);
    }
  };

  return (
    <SettingsSubsection title="Terminal history">
      <SwitchRow
        label="Show earlier terminal output after a restart"
        description="A reopened terminal shows what it printed before the window closed or Orvlet restarted, above a fresh shell and a restart marker. Secrets are removed and the text stays in the Orvlet data folder on this computer."
        checked={enabled}
        disabled={busy}
        testId="settings-terminal-replay"
        onChange={(next) => void update(next)}
      />
    </SettingsSubsection>
  );
}
