import type { BackgroundActivityState, BackgroundProfile } from "@orvlet/shared/background-activity";

export const BACKGROUND_PROFILE_LABELS: Record<BackgroundProfile, string> = {
  balanced: "Balanced",
  performance: "Performance",
  "battery-saver": "Battery saver",
  custom: "Custom",
};

const PAUSE_LABELS = { battery: "on battery", "low-power": "Low Power Mode", locked: "screen locked" } as const;

/** The status-area text: the profile, and why background checks are paused when they are. */
export function describeBackgroundActivity(state: BackgroundActivityState): string {
  const name = BACKGROUND_PROFILE_LABELS[state.profile];
  return state.paused && state.pauseReason ? `Background: ${name}, paused (${PAUSE_LABELS[state.pauseReason]})` : `Background: ${name}`;
}
