// Pure-CPU Battery, Thermal, and Overnight Power-Budget Governor (ledger row #3406).
// Deterministic policy engine computing AC-vs-battery auto-downshift, quiet fan power caps,
// battery-floor pause/resume with hysteresis, thermal-critical pause/resume, and overnight
// sleep-assertion window gating.

export type PowerSource = "ac" | "battery";
export type ThermalState = "nominal" | "fair" | "serious" | "critical";
export type PowerBudgetProfile = "performance" | "balanced" | "quiet" | "overnight";
export type RecommendedModelTier = "frontier_heavy" | "balanced_workhorse" | "compact_efficient" | "paused";
export type PowerPauseReason =
  | "battery_floor"
  | "thermal_critical"
  | "overnight_unapproved"
  | "outside_overnight_window";

export interface BatteryFloorPolicy {
  /** Pause active work on battery when charge drops to or below this percent. Default: 20. */
  readonly pauseAtOrBelowPercent: number;
  /** Resume battery work only after charge reaches or exceeds this percent (or on AC). Default: 28. */
  readonly resumeAtOrAbovePercent: number;
}

export interface OvernightWindowPolicy {
  /** Local 24-hour start hour [0..23]. Default: 22 (10 PM). */
  readonly startHour: number;
  /** Local 24-hour exclusive end hour [0..23]. Default: 6 (6 AM). */
  readonly endHour: number;
  /** Whether overnight runs may continue on battery above battery floor. Default: true. */
  readonly allowOnBattery: boolean;
}

export interface PowerGovernorConfig {
  readonly batteryFloor: BatteryFloorPolicy;
  readonly overnightWindow: OvernightWindowPolicy;
}

export interface PowerTelemetryInput {
  readonly powerSource: PowerSource;
  readonly batteryPercent: number;
  readonly lowPowerMode?: boolean;
  readonly thermalState: ThermalState;
  readonly profile: PowerBudgetProfile;
  /** Local clock hour [0..23] used for overnight window checks. */
  readonly localHour?: number;
  /** Explicit user approval required before holding macOS IOPMAssertion overnight. */
  readonly overnightApproved?: boolean;
}

export interface PowerGovernorHysteresisState {
  readonly pausedForBatteryFloor: boolean;
  readonly pausedForThermalCritical: boolean;
  readonly sleepAssertionActive: boolean;
  readonly lastMode: "active" | "downshifted" | "paused";
}

export interface PowerBudgetDecision {
  readonly mode: "active" | "downshifted" | "paused";
  readonly pauseReason?: PowerPauseReason;
  readonly maxConcurrency: number;
  readonly maxContextTokens: number;
  readonly speculativeDecodeEnabled: boolean;
  readonly quietFanPowerCapWatts: number;
  readonly recommendedModelTier: RecommendedModelTier;
  readonly holdSleepAssertion: boolean;
  readonly checkpointRecommended: boolean;
  readonly reasons: readonly string[];
  readonly nextState: PowerGovernorHysteresisState;
}

export const DEFAULT_POWER_GOVERNOR_CONFIG: PowerGovernorConfig = {
  batteryFloor: {
    pauseAtOrBelowPercent: 20,
    resumeAtOrAbovePercent: 28,
  },
  overnightWindow: {
    startHour: 22,
    endHour: 6,
    allowOnBattery: true,
  },
};

export function createInitialPowerGovernorState(): PowerGovernorHysteresisState {
  return {
    pausedForBatteryFloor: false,
    pausedForThermalCritical: false,
    sleepAssertionActive: false,
    lastMode: "active",
  };
}

function clampBatteryPercent(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, value));
}

function normalizeHour(hour: number): number {
  const truncated = Math.trunc(hour);
  return ((truncated % 24) + 24) % 24;
}

export function normalizePowerGovernorConfig(partial?: {
  readonly batteryFloor?: Partial<BatteryFloorPolicy>;
  readonly overnightWindow?: Partial<OvernightWindowPolicy>;
}): PowerGovernorConfig {
  const rawPause = partial?.batteryFloor?.pauseAtOrBelowPercent ?? DEFAULT_POWER_GOVERNOR_CONFIG.batteryFloor.pauseAtOrBelowPercent;
  const pauseAtOrBelowPercent = Math.max(5, Math.min(80, Math.trunc(rawPause)));
  const rawResume = partial?.batteryFloor?.resumeAtOrAbovePercent ?? DEFAULT_POWER_GOVERNOR_CONFIG.batteryFloor.resumeAtOrAbovePercent;
  const resumeAtOrAbovePercent = Math.max(pauseAtOrBelowPercent + 2, Math.min(95, Math.trunc(rawResume)));
  const startHour = normalizeHour(partial?.overnightWindow?.startHour ?? DEFAULT_POWER_GOVERNOR_CONFIG.overnightWindow.startHour);
  const endHour = normalizeHour(partial?.overnightWindow?.endHour ?? DEFAULT_POWER_GOVERNOR_CONFIG.overnightWindow.endHour);
  const allowOnBattery = partial?.overnightWindow?.allowOnBattery ?? DEFAULT_POWER_GOVERNOR_CONFIG.overnightWindow.allowOnBattery;
  return {
    batteryFloor: { pauseAtOrBelowPercent, resumeAtOrAbovePercent },
    overnightWindow: { startHour, endHour, allowOnBattery },
  };
}

export function isWithinOvernightWindow(localHour: number, window: OvernightWindowPolicy): boolean {
  const hour = normalizeHour(localHour);
  const start = normalizeHour(window.startHour);
  const end = normalizeHour(window.endHour);
  if (start === end) return true;
  if (start < end) return hour >= start && hour < end;
  return hour >= start || hour < end;
}

interface ProfileBudgetSpec {
  readonly maxConcurrency: number;
  readonly maxContextTokens: number;
  readonly speculativeDecodeEnabled: boolean;
  readonly quietFanPowerCapWatts: number;
  readonly tier: Exclude<RecommendedModelTier, "paused">;
}

const AC_PROFILE_BUDGETS: Readonly<Record<PowerBudgetProfile, ProfileBudgetSpec>> = {
  performance: {
    maxConcurrency: 4,
    maxContextTokens: 131_072,
    speculativeDecodeEnabled: true,
    quietFanPowerCapWatts: 95,
    tier: "frontier_heavy",
  },
  balanced: {
    maxConcurrency: 2,
    maxContextTokens: 65_536,
    speculativeDecodeEnabled: true,
    quietFanPowerCapWatts: 55,
    tier: "balanced_workhorse",
  },
  quiet: {
    maxConcurrency: 1,
    maxContextTokens: 32_768,
    speculativeDecodeEnabled: false,
    quietFanPowerCapWatts: 25,
    tier: "compact_efficient",
  },
  overnight: {
    maxConcurrency: 2,
    maxContextTokens: 65_536,
    speculativeDecodeEnabled: true,
    quietFanPowerCapWatts: 45,
    tier: "balanced_workhorse",
  },
};

function evaluateBatteryFloorPause(
  input: PowerTelemetryInput,
  prev: PowerGovernorHysteresisState,
  floor: BatteryFloorPolicy,
): { readonly paused: boolean; readonly reason?: string } {
  const pct = clampBatteryPercent(input.batteryPercent);
  if (input.powerSource === "ac") {
    return { paused: false };
  }
  if (pct <= floor.pauseAtOrBelowPercent) {
    return {
      paused: true,
      reason: `Battery at ${pct}% reached pause floor (${floor.pauseAtOrBelowPercent}%).`,
    };
  }
  if (prev.pausedForBatteryFloor && pct < floor.resumeAtOrAbovePercent) {
    return {
      paused: true,
      reason: `Battery at ${pct}% remains below resume hysteresis threshold (${floor.resumeAtOrAbovePercent}%).`,
    };
  }
  return { paused: false };
}

function evaluateThermalPause(
  thermalState: ThermalState,
  prev: PowerGovernorHysteresisState,
): { readonly paused: boolean; readonly reason?: string } {
  if (thermalState === "critical") {
    return { paused: true, reason: "Thermal state is critical; pausing local compute." };
  }
  if (prev.pausedForThermalCritical && thermalState === "serious") {
    return { paused: true, reason: "Thermal state remains serious after critical pause; waiting for fair/nominal recovery." };
  }
  return { paused: false };
}

function buildPausedDecision(
  pauseReason: PowerPauseReason,
  reasonText: string,
  prev: PowerGovernorHysteresisState,
  flags: { readonly pausedForBatteryFloor: boolean; readonly pausedForThermalCritical: boolean },
): PowerBudgetDecision {
  const checkpointRecommended = prev.lastMode !== "paused";
  return {
    mode: "paused",
    pauseReason,
    maxConcurrency: 0,
    maxContextTokens: 0,
    speculativeDecodeEnabled: false,
    quietFanPowerCapWatts: 0,
    recommendedModelTier: "paused",
    holdSleepAssertion: false,
    checkpointRecommended,
    reasons: [reasonText],
    nextState: {
      pausedForBatteryFloor: flags.pausedForBatteryFloor,
      pausedForThermalCritical: flags.pausedForThermalCritical,
      sleepAssertionActive: false,
      lastMode: "paused",
    },
  };
}

export function evaluatePowerBudget(
  input: PowerTelemetryInput,
  previousState: PowerGovernorHysteresisState = createInitialPowerGovernorState(),
  config: PowerGovernorConfig = DEFAULT_POWER_GOVERNOR_CONFIG,
): PowerBudgetDecision {
  const thermalCheck = evaluateThermalPause(input.thermalState, previousState);
  const batteryCheck = evaluateBatteryFloorPause(input, previousState, config.batteryFloor);

  if (thermalCheck.paused) {
    return buildPausedDecision(
      "thermal_critical",
      thermalCheck.reason ?? "Thermal critical pause.",
      previousState,
      { pausedForBatteryFloor: batteryCheck.paused, pausedForThermalCritical: true },
    );
  }
  if (batteryCheck.paused) {
    return buildPausedDecision(
      "battery_floor",
      batteryCheck.reason ?? "Battery floor pause.",
      previousState,
      { pausedForBatteryFloor: true, pausedForThermalCritical: false },
    );
  }

  if (input.profile === "overnight") {
    if (!input.overnightApproved) {
      return buildPausedDecision(
        "overnight_unapproved",
        "Overnight batch profile requires explicit user approval before holding a sleep assertion.",
        previousState,
        { pausedForBatteryFloor: false, pausedForThermalCritical: false },
      );
    }
    const hour = input.localHour ?? 0;
    if (!isWithinOvernightWindow(hour, config.overnightWindow)) {
      return buildPausedDecision(
        "outside_overnight_window",
        `Local hour ${normalizeHour(hour)}:00 is outside overnight window (${config.overnightWindow.startHour}:00-${config.overnightWindow.endHour}:00).`,
        previousState,
        { pausedForBatteryFloor: false, pausedForThermalCritical: false },
      );
    }
    if (input.powerSource === "battery" && !config.overnightWindow.allowOnBattery) {
      return buildPausedDecision(
        "battery_floor",
        "Overnight policy requires AC power.",
        previousState,
        { pausedForBatteryFloor: true, pausedForThermalCritical: false },
      );
    }
  }

  const base = AC_PROFILE_BUDGETS[input.profile];
  let maxConcurrency = base.maxConcurrency;
  let maxContextTokens = base.maxContextTokens;
  let speculativeDecodeEnabled = base.speculativeDecodeEnabled;
  let quietFanPowerCapWatts = base.quietFanPowerCapWatts;
  let recommendedModelTier: RecommendedModelTier = base.tier;
  const reasons: string[] = [];
  let downshifted = false;

  if (input.powerSource === "battery") {
    downshifted = true;
    maxConcurrency = 1;
    maxContextTokens = Math.min(maxContextTokens, 32_768);
    speculativeDecodeEnabled = false;
    quietFanPowerCapWatts = Math.min(quietFanPowerCapWatts, 22);
    recommendedModelTier = "compact_efficient";
    reasons.push("Running on battery; downshifted concurrency, context ceiling, and fan power cap.");
  }

  if (input.lowPowerMode) {
    downshifted = true;
    maxConcurrency = 1;
    maxContextTokens = Math.min(maxContextTokens, 16_384);
    speculativeDecodeEnabled = false;
    quietFanPowerCapWatts = Math.min(quietFanPowerCapWatts, 15);
    recommendedModelTier = "compact_efficient";
    reasons.push("macOS Low Power Mode active; applying low-watt compact budget.");
  }

  if (input.thermalState === "fair") {
    downshifted = true;
    maxConcurrency = Math.max(1, Math.min(maxConcurrency, 2));
    quietFanPowerCapWatts = Math.min(quietFanPowerCapWatts, 40);
    if (recommendedModelTier === "frontier_heavy") {
      recommendedModelTier = "balanced_workhorse";
    }
    reasons.push("Thermal state is fair; applying moderate power cap.");
  } else if (input.thermalState === "serious") {
    downshifted = true;
    maxConcurrency = 1;
    maxContextTokens = Math.min(maxContextTokens, 24_576);
    speculativeDecodeEnabled = false;
    quietFanPowerCapWatts = Math.min(quietFanPowerCapWatts, 20);
    recommendedModelTier = "compact_efficient";
    reasons.push("Thermal state is serious; throttling to single-stream compact tier.");
  }

  const holdSleepAssertion = input.profile === "overnight" && Boolean(input.overnightApproved);
  if (holdSleepAssertion) {
    reasons.push("Holding user-approved overnight idle-sleep assertion within schedule window.");
  }
  if (reasons.length === 0) {
    reasons.push(`Operating at nominal AC ${input.profile} budget.`);
  }

  const mode: "active" | "downshifted" = downshifted ? "downshifted" : "active";
  return {
    mode,
    maxConcurrency,
    maxContextTokens,
    speculativeDecodeEnabled,
    quietFanPowerCapWatts,
    recommendedModelTier,
    holdSleepAssertion,
    checkpointRecommended: false,
    reasons,
    nextState: {
      pausedForBatteryFloor: false,
      pausedForThermalCritical: false,
      sleepAssertionActive: holdSleepAssertion,
      lastMode: mode,
    },
  };
}
