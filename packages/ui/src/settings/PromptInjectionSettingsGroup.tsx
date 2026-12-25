// Settings → Privacy & network → Prompt-injection warnings (specs/prompt-injection-warnings.md).
import {
  DEFAULT_PROMPT_INJECTION_ON_DETECTION,
  type PromptInjectionOnDetection,
} from "@orvlet/shared/prompt-injection";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { logger } from "@/logger.js";
import { SettingsSubsection } from "@/settings/SettingsFormRows.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";

const OPTIONS: Array<{ value: PromptInjectionOnDetection; label: string }> = [
  { value: "warn", label: "Warn" },
  { value: "ask", label: "Ask before continuing" },
  { value: "off", label: "Off" },
];

export function PromptInjectionSettingsGroup() {
  const { settings, update } = useSettings();
  const value = settings?.promptInjection?.onDetection ?? DEFAULT_PROMPT_INJECTION_ON_DETECTION;
  return (
    <SettingsSubsection
      title="Prompt-injection warnings"
      description="Orvlet checks web pages, MCP results, files outside the project and knowledge passages on this Mac, without a model call, for text that tries to give the model instructions. A flagged result gets a warning badge and a note to the model. It is advice: approvals and the sandbox stay in charge."
    >
      <SettingsRow
        label="When a result looks like an injection"
        description="Warn continues with the note. Ask pauses the task until you choose whether the model sees the result. Applies to tasks started after the change."
        control={
          <Select
            value={value}
            onValueChange={(next) =>
              void update({ promptInjection: { onDetection: next as PromptInjectionOnDetection } }).catch((error: unknown) =>
                logger.warn("[prompt-injection] could not save the setting", error),
              )
            }
          >
            <SelectTrigger
              size="lg"
              aria-label="When a result looks like an injection"
              className="w-56 min-w-0 justify-between"
              data-testid="settings-prompt-injection-mode"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {OPTIONS.map((option) => (
                <SelectItem key={option.value} value={option.value}>
                  {option.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        }
      />
    </SettingsSubsection>
  );
}
