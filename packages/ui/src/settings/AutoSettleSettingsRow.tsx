// Settings → General → Auto-settle (specs/settle-snooze.md, row 3180).
import { Input } from "@/components/ui/input.js";
import { Switch } from "@/components/ui/switch.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";
import {
  AUTO_SETTLE_MAX_IDLE_DAYS,
  AUTO_SETTLE_MIN_IDLE_DAYS,
  useTaskRestStore,
} from "@/sidebar-tasks/taskRest.js";

export function AutoSettleSettingsRow() {
  const settings = useTaskRestStore((state) => state.settings);
  const setSettings = useTaskRestStore((state) => state.setSettings);
  const subordinateDisabled = !settings.autoSettleEnabled;
  return (
    <>
      <SettingsRow
        label="Auto-settle idle tasks"
        description="Hides tasks you have not touched for the chosen number of days, and tasks whose pull request merged or closed. A task with a run, a question, an approval or a watched open pull request is never settled. Settled tasks stay under Settled and snoozed."
        control={
          <Switch
            checked={settings.autoSettleEnabled}
            aria-label="Auto-settle idle tasks"
            data-testid="settings-auto-settle"
            onCheckedChange={(next) => setSettings({ autoSettleEnabled: next })}
          />
        }
      />
      <SettingsRow
        label="Settle after idle days"
        description={`Between ${AUTO_SETTLE_MIN_IDLE_DAYS} and ${AUTO_SETTLE_MAX_IDLE_DAYS} days. The default is 3.`}
        control={
          <Input
            type="number"
            min={AUTO_SETTLE_MIN_IDLE_DAYS}
            max={AUTO_SETTLE_MAX_IDLE_DAYS}
            disabled={subordinateDisabled}
            aria-label="Settle after idle days"
            data-testid="settings-auto-settle-days"
            className="w-20 tabular-nums"
            value={settings.autoSettleIdleDays}
            onChange={(event) => setSettings({ autoSettleIdleDays: Number(event.target.value) })}
          />
        }
      />
      <SettingsRow
        label="Keep tasks with an open pull request"
        description="Idle tasks that still have an open pull request are not settled."
        control={
          <Switch
            checked={settings.autoSettleKeepOpenPr}
            disabled={subordinateDisabled}
            aria-label="Keep tasks with an open pull request"
            data-testid="settings-auto-settle-keep-open-pr"
            onCheckedChange={(next) => setSettings({ autoSettleKeepOpenPr: next })}
          />
        }
      />
    </>
  );
}
