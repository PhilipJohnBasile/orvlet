// Settings → General → Resume at reset (row 3181, specs/resume-at-reset.md).
import { Switch } from "@/components/ui/switch.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";
import { useResumeAtResetStore } from "@/sidebar-tasks/resumeAtResetStore.js";

export function ResumeAtResetSettingsRow() {
  const enabled = useResumeAtResetStore((state) => state.settings.resumeAtResetDefault);
  const setEnabled = useResumeAtResetStore((state) => state.setResumeAtResetDefault);
  return (
    <SettingsRow
      label="Resume tasks when a usage limit resets"
      description="When a run stops on a provider usage or rate limit that reports a reset time, schedule one ordinary follow-up at that time. Nothing is sent early and no network request is made; a task with no reported reset time offers a manual Resume instead."
      control={
        <Switch
          checked={enabled}
          aria-label="Resume tasks when a usage limit resets"
          data-testid="settings-resume-at-reset-default"
          onCheckedChange={setEnabled}
        />
      }
    />
  );
}
