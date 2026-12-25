/**
 * Apple Silicon macOS Chromium runtime flags and App Nap suspension policy.
 * Pure switch resolution and suspension predicate allow deterministic unit tests without Electron.
 */

export interface ChromiumRuntimeSwitch {
  readonly name: string;
  readonly value?: string;
}

export interface ResolveMacOsChromiumRuntimeSwitchesOptions {
  readonly hardwareAccelerationEnabled: boolean;
  readonly platform?: NodeJS.Platform;
  readonly arch?: string;
  readonly existingEnabledFeatures?: string;
  readonly existingDisabledFeatures?: string;
}

export interface ChromiumCommandLineApp {
  readonly commandLine: {
    appendSwitch(switchName: string, value?: string): void;
    getSwitchValue?(switchName: string): string;
  };
}

export interface ApplyMacOsChromiumRuntimeFlagsOptions {
  readonly hardwareAccelerationEnabled: boolean;
  readonly platform?: NodeJS.Platform;
  readonly arch?: string;
}

export interface AppSuspensionBlockerState {
  readonly keepAwakeSetting: boolean;
  readonly activeTaskCount: number;
  readonly activeTrainingCount: number;
  readonly activeRecordingCount: number;
  readonly scheduledRunActive?: boolean;
  readonly remoteControlListening?: boolean;
}

const DISABLED_CHROMIUM_FEATURES = [
  "MediaRouter",
  "DialMediaRouteProvider",
  "AutofillServerCommunication",
] as const;

function mergeFeatureList(existing: string | undefined, additions: readonly string[]): string {
  const features: string[] = [];
  const seen = new Set<string>();
  for (const raw of [...(existing ?? "").split(","), ...additions]) {
    const trimmed = raw.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    features.push(trimmed);
  }
  return features.join(",");
}

/** Resolves Chromium command-line switches for Apple Silicon Metal/Skia and telemetry suppression. */
export function resolveMacOsChromiumRuntimeSwitches(
  options: ResolveMacOsChromiumRuntimeSwitchesOptions,
): readonly ChromiumRuntimeSwitch[] {
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const switches: ChromiumRuntimeSwitch[] = [];

  if (platform === "darwin" && arch === "arm64" && options.hardwareAccelerationEnabled) {
    switches.push({
      name: "enable-features",
      value: mergeFeatureList(options.existingEnabledFeatures, ["SkiaGraphite"]),
    });
  }

  switches.push(
    { name: "disable-background-networking" },
    { name: "disable-component-update" },
    { name: "disable-domain-reliability" },
    { name: "disable-breakpad" },
    {
      name: "disable-features",
      value: mergeFeatureList(options.existingDisabledFeatures, DISABLED_CHROMIUM_FEATURES),
    },
  );

  return switches;
}

/** Applies Chromium runtime switches before `app.whenReady()`. */
export function applyMacOsChromiumRuntimeFlags(
  app: ChromiumCommandLineApp,
  options: ApplyMacOsChromiumRuntimeFlagsOptions,
): readonly ChromiumRuntimeSwitch[] {
  const existingEnabledFeatures = app.commandLine.getSwitchValue?.("enable-features");
  const existingDisabledFeatures = app.commandLine.getSwitchValue?.("disable-features");
  const switches = resolveMacOsChromiumRuntimeSwitches({
    ...options,
    existingEnabledFeatures,
    existingDisabledFeatures,
  });

  for (const item of switches) {
    if (item.value === undefined) {
      app.commandLine.appendSwitch(item.name);
    } else {
      app.commandLine.appendSwitch(item.name, item.value);
    }
  }

  return switches;
}

/**
 * Releases `powerSaveBlocker("prevent-app-suspension")` strictly when idle so macOS App Nap can
 * drop background CPU usage toward zero while still protecting active tasks, training, and capture.
 */
export function shouldHoldAppSuspensionBlocker(state: AppSuspensionBlockerState): boolean {
  if (state.scheduledRunActive || state.remoteControlListening) return true;
  if (state.activeTrainingCount > 0 || state.activeRecordingCount > 0) return true;
  return state.keepAwakeSetting && state.activeTaskCount > 0;
}
