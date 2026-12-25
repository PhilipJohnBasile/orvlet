/**
 * Settings → Terminal → Command blocks (specs/terminal-workbench.md): shell integration (on by
 * default) and fix suggestions for failed commands (off by default). Stored with the local Host's
 * settings.
 */
import { useCallback, useState } from "react";
import { useLocalSettingsUpdate, useOptionalSettingsSnapshot } from "@/hooks/useSettingService.js";
import { logger } from "@/logger.js";
import { SettingsSubsection, SwitchRow } from "@/settings/SettingsFormRows.js";

export function TerminalWorkbenchSettingsGroup() {
  const settings = useOptionalSettingsSnapshot();
  const write = useLocalSettingsUpdate();
  const integration = settings?.terminalShellIntegration !== false;
  const suggestFixes = settings?.terminalSuggestFixes === true;
  const [busy, setBusy] = useState(false);

  const update = useCallback(
    async (patch: { terminalShellIntegration?: boolean; terminalSuggestFixes?: boolean }) => {
      setBusy(true);
      try {
        await write(patch);
      } catch (error) {
        logger.warn("[TerminalSettings] saving settings failed", error);
      } finally {
        setBusy(false);
      }
    },
    [write],
  );

  return (
    <SettingsSubsection title="Command blocks">
      <SwitchRow
        label="Shell integration"
        description="Marks where each command starts and ends, so the terminal can show command blocks. Applies to new zsh and bash terminals."
        checked={integration}
        disabled={busy}
        testId="settings-terminal-shell-integration"
        onChange={(next) => void update({ terminalShellIntegration: next })}
      />
      <SwitchRow
        label="Suggest fixes for failed commands"
        description="When a command fails in the terminal, its command and the end of its output (secrets removed) are sent to your current model, which proposes a fix. Nothing runs until you choose it."
        checked={suggestFixes}
        disabled={busy}
        testId="settings-terminal-suggest-fixes"
        onChange={(next) => void update({ terminalSuggestFixes: next })}
      />
    </SettingsSubsection>
  );
}
