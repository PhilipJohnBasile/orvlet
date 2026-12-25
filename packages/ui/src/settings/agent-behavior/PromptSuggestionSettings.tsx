// Settings → Agent behavior → Prompt suggestions (specs/prompt-suggestions.md).
import { toast } from "@/components/ui/toast.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { getErrorMessage } from "@/lib/errorMessage.js";
import { SettingsSubsection, SwitchRow } from "@/settings/SettingsFormRows.js";
import { resolvePromptSuggestionSettings } from "@/v4/composer/promptSuggestions.js";

export function PromptSuggestionSettings() {
  const { settings, update } = useSettings();
  const current = resolvePromptSuggestionSettings(settings?.promptSuggestions);
  const save = async (change: Partial<typeof current>): Promise<void> => {
    try {
      await update({ promptSuggestions: { ...current, ...change } });
    } catch (error) {
      toast(`Could not save: ${getErrorMessage(error)}`, { variant: "warning" });
    }
  };
  return (
    <SettingsSubsection title="Prompt suggestions">
      <SwitchRow
        label="Suggest prompts from project and editor context"
        description="The new-task composer and active file editor offer local prompts from project files and visible editor lines. Nothing is sent."
        checked={current.projectFiles}
        testId="settings-prompt-suggestions-project"
        onChange={(projectFiles) => save({ projectFiles })}
      />
      <SwitchRow
        label="Suggest prompts from connected apps"
        description="The new-task composer offers a prompt for Apple Calendar or Reminders access you already granted, and for your MCP servers. Orvlet only reads their local status; nothing is connected or sent."
        checked={current.connectedApps}
        testId="settings-prompt-suggestions-connected"
        onChange={(connectedApps) => save({ connectedApps })}
      />
      <SwitchRow
        label="Suggest prompts for the web page in the browser pane"
        description="While the browser pane shows a page, the empty composer offers prompts and a tip for that kind of page. Only the site, path and title are used, locally; nothing is sent until you choose one."
        checked={current.webPages}
        testId="settings-prompt-suggestions-web"
        onChange={(webPages) => save({ webPages })}
      />
      <SwitchRow
        label="Suggest a next prompt after each answer"
        description="After an answer, the task's model suggests your likely next prompt. Each suggestion is one extra request to that model and may cost money."
        checked={current.nextPrompt}
        testId="settings-prompt-suggestions-next"
        onChange={(nextPrompt) => save({ nextPrompt })}
      />
      <SwitchRow
        label="Also suggest when the task uses a cloud model"
        description="Without this, next-prompt suggestions are made only by local models on this Mac. Cloud requests may cost money."
        checked={current.nextPromptCloud}
        disabled={!current.nextPrompt}
        testId="settings-prompt-suggestions-next-cloud"
        onChange={(nextPromptCloud) => save({ nextPromptCloud })}
      />
    </SettingsSubsection>
  );
}
