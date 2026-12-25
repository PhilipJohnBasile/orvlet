import { toast } from "@/components/ui/toast.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { logger } from "@/logger.js";
import { SettingsSubsection, SwitchRow } from "@/settings/SettingsFormRows.js";

export const TID_SETTINGS_PROMPT_HISTORY_SWITCH = "settings-prompt-history-switch";

/**
 * Settings → Data & storage → History: "Save prompt history" (`historyPersistence`, on by default).
 * Off sends `historyPersistence: "none"` to agent sessions, which then record no accepted prompt
 * in the input history store (specs/history-persistence.md).
 */
export function PromptHistorySetting() {
  const { settings, update } = useSettings();
  const enabled = settings ? settings.historyPersistence !== "none" : true;

  const save = async (checked: boolean) => {
    try {
      await update({ historyPersistence: checked ? "save-all" : "none" });
    } catch (error) {
      logger.warn("[prompt-history] settings update failed", error);
      toast("Could not save the prompt history setting.", { variant: "warning" });
    }
  };

  return (
    <SettingsSubsection title="History">
      <SwitchRow
        label="Save prompt history"
        description="Keep the prompts you send so ↑ in the composer can bring them back. Off saves no new prompts from tasks started or reopened afterwards; prompts saved earlier stay until you delete the task or all data. Task conversations are always saved; use a temporary chat to leave no trace."
        checked={enabled}
        disabled={!settings}
        testId={TID_SETTINGS_PROMPT_HISTORY_SWITCH}
        onChange={save}
      />
    </SettingsSubsection>
  );
}
