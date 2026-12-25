// Settings → General → Background activity (specs/background-activity.md, row 3175).
import { BACKGROUND_INTERVAL_LIMITS, BACKGROUND_PROFILES, type BackgroundProfile } from "@orvlet/shared/background-activity";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { Switch } from "@/components/ui/switch.js";
import { useBackgroundActivity } from "@/hooks/useBackgroundActivity.js";
import { BACKGROUND_PROFILE_LABELS, describeBackgroundActivity } from "@/lib/backgroundActivityLabel.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";
import { useBackgroundActivityStore } from "@/store/backgroundActivityStore.js";

export function BackgroundActivitySettingsRow() {
  const profile = useBackgroundActivityStore((state) => state.profile);
  const custom = useBackgroundActivityStore((state) => state.custom);
  const setProfile = useBackgroundActivityStore((state) => state.setProfile);
  const setCustom = useBackgroundActivityStore((state) => state.setCustom);
  const state = useBackgroundActivity();
  const seconds = (key: "refreshSeconds" | "healthSeconds", label: string) => (
    <SettingsRow
      label={label}
      description={`Between ${BACKGROUND_INTERVAL_LIMITS.min} and ${BACKGROUND_INTERVAL_LIMITS.max} seconds.`}
      control={
        <input
          type="number"
          min={BACKGROUND_INTERVAL_LIMITS.min}
          max={BACKGROUND_INTERVAL_LIMITS.max}
          aria-label={label}
          data-testid={`settings-background-${key}`}
          className="w-24 rounded-md border bg-background px-2 py-1 text-ui-base"
          value={custom[key]}
          onChange={(event) => setCustom({ [key]: Number(event.target.value) })}
        />
      }
    />
  );
  const toggle = (key: "pauseOnBattery" | "pauseOnLowPower" | "pauseWhenLocked", label: string) => (
    <SettingsRow
      label={label}
      description="A running agent turn is never interrupted."
      control={<Switch checked={custom[key]} aria-label={label} data-testid={`settings-background-${key}`} onCheckedChange={(next) => setCustom({ [key]: next })} />}
    />
  );
  return (
    <>
      <SettingsRow
        label="Background activity"
        description={`How often Orvlet refreshes pull request status and checks model engines in the background, and when it pauses. Now: ${describeBackgroundActivity(state)}.`}
        control={
          <Select value={profile} onValueChange={(value) => setProfile(value as BackgroundProfile)}>
            <SelectTrigger aria-label="Background activity profile" className="w-40" data-testid="settings-background-profile">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {BACKGROUND_PROFILES.map((id) => (
                <SelectItem key={id} value={id}>
                  {BACKGROUND_PROFILE_LABELS[id]}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        }
      />
      {profile === "custom" ? (
        <>
          {seconds("refreshSeconds", "Refresh every (seconds)")}
          {seconds("healthSeconds", "Health check every (seconds)")}
          {toggle("pauseOnBattery", "Pause on battery")}
          {toggle("pauseOnLowPower", "Pause in Low Power Mode")}
          {toggle("pauseWhenLocked", "Pause when the screen is locked")}
        </>
      ) : null}
    </>
  );
}
