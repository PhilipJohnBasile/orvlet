// Settings → Skills: "Suggest skills after long tasks" (specs/skill-suggestions.md, "Settings").
import { useEffect, useState } from "react";
import {
  resolveSkillSuggestionPreferences,
  SKILL_SUGGESTION_MIN_TOOL_CALLS_RANGE,
} from "@orvlet/shared";
import { Input } from "@/components/ui/input.js";
import { Switch } from "@/components/ui/switch.js";
import { toast } from "@/components/ui/toast.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { useOptionalBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { logger } from "@/logger.js";
import { SettingsGroupCard, SettingsRow } from "@/settings/SettingsPageParts.js";

export function SkillSuggestionSettings() {
  const { settings, update } = useSettings();
  const suggestionService = useOptionalBaseWorkspaceServices()?.skillSuggestionService ?? null;
  const prefs = resolveSkillSuggestionPreferences(settings?.skillSuggestions);
  const [threshold, setThreshold] = useState(String(prefs.minToolCalls));
  useEffect(() => setThreshold(String(prefs.minToolCalls)), [prefs.minToolCalls]);

  const save = async (patch: { enabled?: boolean; minToolCalls?: number }) => {
    try {
      await update({ skillSuggestions: { ...settings?.skillSuggestions, ...patch } });
      if (patch.enabled === false) await suggestionService?.cancelReview({});
    } catch (error) {
      logger.warn("[skill-suggestions] could not save the setting", error);
      toast("Could not save the setting.", { variant: "warning" });
    }
  };

  const commitThreshold = () => {
    const value = Number(threshold);
    const { min, max } = SKILL_SUGGESTION_MIN_TOOL_CALLS_RANGE;
    if (!Number.isInteger(value) || value < min || value > max) {
      toast(`Enter a whole number from ${min} to ${max}.`, { variant: "warning" });
      setThreshold(String(prefs.minToolCalls));
      return;
    }
    if (value !== prefs.minToolCalls) void save({ minToolCalls: value });
  };

  return (
    <SettingsGroupCard>
      <SettingsRow
        label="Suggest skills after long tasks"
        description="After a task that used many tools, the Title generation model (or the Context compaction model) reads the task and may propose one skill for you to review. Nothing is saved unless you press Save."
        control={
          <Switch
            aria-label="Suggest skills after long tasks"
            checked={prefs.enabled}
            data-testid="settings-skill-suggestions-switch"
            onCheckedChange={(checked) => void save({ enabled: checked })}
          />
        }
      />
      {prefs.enabled ? (
        <SettingsRow
          label="Minimum tool calls"
          description="A task is reviewed when it made at least this many tool calls since its last review."
          control={
            <Input
              className="w-20"
              inputMode="numeric"
              aria-label="Minimum tool calls"
              value={threshold}
              onChange={(event) => setThreshold(event.target.value)}
              onBlur={commitThreshold}
              onKeyDown={(event) => {
                if (event.key === "Enter") commitThreshold();
              }}
            />
          }
        />
      ) : null}
    </SettingsGroupCard>
  );
}
