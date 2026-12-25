// Settings → Remote control → Phone pages (rows 3218-3220, 3203, specs/remote-control.md): per paired
// device, turn on the workspace pages (files, terminal, review, git, pull requests), the scheduled-task
// editor, the settings pages and plain-text answers to agent questions. All off by default, next request.
import type { RemoteControlState } from "@orvlet/shared";
import { SettingsSubsection, SwitchRow } from "@/settings/SettingsFormRows.js";

type Access = { workspace: boolean; schedules: boolean; settings: boolean; answerQuestions: boolean };

export function RemoteControlPhonePagesSubsection({
  state,
  busy,
  onChange,
}: {
  state: RemoteControlState;
  busy: boolean;
  onChange: (deviceId: string, access: Access) => void;
}) {
  const people = state.devices.filter((device) => !device.link);
  if (people.length === 0) return null;
  return (
    <SettingsSubsection
      title="Phone pages"
      description="Off by default. A paired phone sees terminals, files, reviews, scheduled tasks or settings, or answers agent questions, only after you turn the matching switch on here; turn it off to cut access at once. Secrets are never shown."
    >
      {people.map((device) => {
        const access: Access = { workspace: device.phoneAccess?.workspace === true, schedules: device.phoneAccess?.schedules === true, settings: device.phoneAccess?.settings === true, answerQuestions: device.phoneAccess?.answerQuestions === true };
        const row = (key: keyof Access, label: string, description: string) => (
          <SwitchRow
            key={`${device.id}-${key}`}
            label={`${device.name}: ${label}`}
            description={description}
            checked={access[key]}
            disabled={busy}
            testId={`settings-remote-control-phone-${key}-${device.id}`}
            onChange={(checked) => onChange(device.id, { ...access, [key]: checked })}
          />
        );
        return [
          row("workspace", "Terminal, files, review, git and pull requests", "Needs the terminal, file and source-control permissions."),
          row("schedules", "Scheduled tasks", "List, create and edit scheduled tasks. Needs the task operate permission."),
          row("settings", "Settings and diagnostics", "Change non-secret settings and read startup diagnostics. Needs the settings permission."),
          row("answerQuestions", "Answer agent questions", "Answer questions with text or listed choices and attach files. Secrets and plan approvals stay on the Mac. Requires permission to operate tasks."),
        ];
      })}
    </SettingsSubsection>
  );
}
