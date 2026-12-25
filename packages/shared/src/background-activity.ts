// Background activity profile (specs/background-activity.md, row 3175). Pure: turns the chosen profile and
// the machine's power state into the interval of each periodic background check, or a pause. A running agent
// turn is never part of it: only timers that refresh state (pull request status, engine and provider health).
export const BACKGROUND_PROFILES = ["balanced", "performance", "battery-saver", "custom"] as const;
export type BackgroundProfile = (typeof BACKGROUND_PROFILES)[number];

/** The only part of a local MCP preference update a window can consume. */
export interface BackgroundActivityRequest {
  id: string;
  profile: Exclude<BackgroundProfile, "custom">;
}

export function parseBackgroundActivityRequest(value: unknown): BackgroundActivityRequest | null {
  if (!value || typeof value !== "object" || !("id" in value) || !("profile" in value)) return null;
  const { id, profile } = value;
  if (typeof id !== "string" || !/^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/iu.test(id)) return null;
  if (profile !== "balanced" && profile !== "performance" && profile !== "battery-saver") return null;
  return { id, profile };
}

export interface BackgroundCustomSettings {
  /** Seconds between pull request and remote refreshes. */
  refreshSeconds: number;
  /** Seconds between provider and engine health checks. */
  healthSeconds: number;
  pauseOnBattery: boolean;
  pauseOnLowPower: boolean;
  pauseWhenLocked: boolean;
}

export interface BackgroundPowerSignals {
  onBattery: boolean;
  lowPowerMode: boolean;
  screenLocked: boolean;
}

export const BACKGROUND_INTERVAL_LIMITS = { min: 5, max: 3600 } as const;

export const DEFAULT_BACKGROUND_CUSTOM: BackgroundCustomSettings = {
  refreshSeconds: 60,
  healthSeconds: 60,
  pauseOnBattery: false,
  pauseOnLowPower: true,
  pauseWhenLocked: true,
};

const PRESETS: Record<Exclude<BackgroundProfile, "custom">, BackgroundCustomSettings> = {
  balanced: { refreshSeconds: 60, healthSeconds: 60, pauseOnBattery: false, pauseOnLowPower: true, pauseWhenLocked: true },
  performance: { refreshSeconds: 15, healthSeconds: 30, pauseOnBattery: false, pauseOnLowPower: false, pauseWhenLocked: false },
  "battery-saver": { refreshSeconds: 300, healthSeconds: 300, pauseOnBattery: true, pauseOnLowPower: true, pauseWhenLocked: true },
};

export function clampBackgroundSeconds(value: unknown, fallback: number): number {
  const number = typeof value === "number" && Number.isFinite(value) ? Math.round(value) : fallback;
  return Math.min(BACKGROUND_INTERVAL_LIMITS.max, Math.max(BACKGROUND_INTERVAL_LIMITS.min, number));
}

export function sanitizeBackgroundCustom(value: unknown): BackgroundCustomSettings {
  const raw = value && typeof value === "object" ? (value as Record<string, unknown>) : {};
  return {
    refreshSeconds: clampBackgroundSeconds(raw.refreshSeconds, DEFAULT_BACKGROUND_CUSTOM.refreshSeconds),
    healthSeconds: clampBackgroundSeconds(raw.healthSeconds, DEFAULT_BACKGROUND_CUSTOM.healthSeconds),
    pauseOnBattery: raw.pauseOnBattery === true,
    pauseOnLowPower: raw.pauseOnLowPower !== false,
    pauseWhenLocked: raw.pauseWhenLocked !== false,
  };
}

export function sanitizeBackgroundProfile(value: unknown): BackgroundProfile {
  return (BACKGROUND_PROFILES as readonly string[]).includes(value as string) ? (value as BackgroundProfile) : "balanced";
}

export interface BackgroundActivityState {
  profile: BackgroundProfile;
  /** Interval in ms of each periodic check, or null while paused. */
  refreshMs: number | null;
  healthMs: number | null;
  paused: boolean;
  /** Why timers are paused, for the status area. */
  pauseReason?: "battery" | "low-power" | "locked";
}

export function resolveBackgroundActivity(
  profile: BackgroundProfile,
  custom: BackgroundCustomSettings,
  signals: BackgroundPowerSignals,
): BackgroundActivityState {
  const settings = profile === "custom" ? custom : PRESETS[profile];
  const pauseReason: BackgroundActivityState["pauseReason"] | undefined = settings.pauseWhenLocked && signals.screenLocked
    ? "locked"
    : settings.pauseOnLowPower && signals.lowPowerMode
      ? "low-power"
      : settings.pauseOnBattery && signals.onBattery
        ? "battery"
        : undefined;
  if (pauseReason) return { profile, refreshMs: null, healthMs: null, paused: true, pauseReason };
  return { profile, refreshMs: settings.refreshSeconds * 1000, healthMs: settings.healthSeconds * 1000, paused: false };
}
