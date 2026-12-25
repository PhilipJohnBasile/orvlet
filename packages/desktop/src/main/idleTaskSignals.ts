// Main's local signals for idle-time tasks (specs/idle-time-tasks.md): keyboard/mouse idle time,
// running tasks, power source, thermal state, Low Power Mode, memory pressure, and event-driven
// background throttling for Chronicle, Spotlight, and local indexing consumers. Nothing leaves this Mac.
import {
  PlatformChannels,
  type IdleTaskSignals,
  type IdleTaskThermalState,
  type PlatformMemoryPressureLevel,
  type PlatformSystemTelemetry,
} from "@orvlet/shared";

export type IdleTaskMemoryPressureLevel = "normal" | PlatformMemoryPressureLevel;

export interface IdleTaskPowerMonitor {
  getSystemIdleTime(): number;
  isOnBatteryPower(): boolean;
  getCurrentThermalState?(): string;
  on?(event: string, listener: (...args: unknown[]) => void): unknown;
  off?(event: string, listener: (...args: unknown[]) => void): unknown;
  removeListener?(event: string, listener: (...args: unknown[]) => void): unknown;
}

export interface BackgroundPowerThrottleState {
  thermalState: IdleTaskThermalState;
  onBatteryPower: boolean;
  speedLimit?: number;
  lowPowerMode?: boolean;
  memoryPressure?: IdleTaskMemoryPressureLevel;
  shouldPauseBackground: boolean;
  backoffFactor: number;
  reasons: string[];
  updatedAt: number;
}

export type BackgroundPowerThrottleListener = (state: BackgroundPowerThrottleState) => void;

const THERMAL_STATES: readonly IdleTaskThermalState[] = ["unknown", "nominal", "fair", "serious", "critical"];

export function normalizeThermalState(raw: string | undefined, platform: NodeJS.Platform = process.platform): IdleTaskThermalState {
  if (platform !== "darwin") return "unknown";
  return THERMAL_STATES.includes(raw as IdleTaskThermalState) ? (raw as IdleTaskThermalState) : "unknown";
}

export function normalizeMemoryPressureLevel(raw: unknown): IdleTaskMemoryPressureLevel {
  return raw === "warning" || raw === "critical" ? raw : "normal";
}

export function evaluateBackgroundPowerThrottle(params: {
  thermalState: IdleTaskThermalState;
  onBatteryPower: boolean;
  speedLimit?: number;
  lowPowerMode?: boolean;
  memoryPressure?: IdleTaskMemoryPressureLevel;
  updatedAt?: number;
}): BackgroundPowerThrottleState {
  const reasons: string[] = [];
  let backoffFactor = 1;
  let shouldPauseBackground = false;
  const memoryPressure =
    params.memoryPressure === undefined ? undefined : normalizeMemoryPressureLevel(params.memoryPressure);

  if (params.thermalState === "critical") {
    shouldPauseBackground = true;
    backoffFactor = 4;
    reasons.push("thermal-critical");
  } else if (params.thermalState === "serious") {
    shouldPauseBackground = true;
    backoffFactor = 3;
    reasons.push("thermal-serious");
  } else if (params.thermalState === "fair") {
    backoffFactor = Math.max(backoffFactor, 2);
    reasons.push("thermal-fair");
  }

  if (params.lowPowerMode) {
    shouldPauseBackground = true;
    backoffFactor = Math.max(backoffFactor, 3);
    reasons.push("low-power-mode");
  }

  if (memoryPressure === "critical") {
    shouldPauseBackground = true;
    backoffFactor = Math.max(backoffFactor, 4);
    reasons.push("memory-pressure-critical");
  } else if (memoryPressure === "warning") {
    backoffFactor = Math.max(backoffFactor, 2);
    reasons.push("memory-pressure-warning");
  }

  if (params.onBatteryPower) {
    backoffFactor = Math.max(backoffFactor, 2);
    reasons.push("on-battery");
  }

  if (typeof params.speedLimit === "number" && Number.isFinite(params.speedLimit) && params.speedLimit < 100) {
    if (params.speedLimit <= 50) {
      shouldPauseBackground = true;
      backoffFactor = Math.max(backoffFactor, 4);
    } else {
      backoffFactor = Math.max(backoffFactor, 2);
    }
    reasons.push(`speed-limit-${Math.max(0, Math.round(params.speedLimit))}`);
  }

  return {
    thermalState: params.thermalState,
    onBatteryPower: params.onBatteryPower,
    ...(params.speedLimit === undefined ? {} : { speedLimit: params.speedLimit }),
    ...(params.lowPowerMode === undefined ? {} : { lowPowerMode: params.lowPowerMode }),
    ...(memoryPressure === undefined ? {} : { memoryPressure }),
    shouldPauseBackground,
    backoffFactor,
    reasons,
    updatedAt: params.updatedAt ?? Date.now(),
  };
}

/**
 * Aligns Electron idle signals with local macOS telemetry (`thermalState`, `isLowPowerModeEnabled`)
 * and OS memory pressure into one consistent background-work throttle/pause decision.
 */
export function evaluateIdleTaskSignalsThrottle(params: {
  signals?: Partial<IdleTaskSignals>;
  telemetry?: Pick<PlatformSystemTelemetry, "thermalState" | "isLowPowerModeEnabled">;
  memoryPressure?: IdleTaskMemoryPressureLevel;
  speedLimit?: number;
  platform?: NodeJS.Platform;
  updatedAt?: number;
}): BackgroundPowerThrottleState {
  const platform = params.platform ?? process.platform;
  const telemetryThermal = normalizeThermalState(params.telemetry?.thermalState, platform);
  const signalThermal = normalizeThermalState(params.signals?.thermalState, platform);
  const thermalState = telemetryThermal !== "unknown" ? telemetryThermal : signalThermal;
  const lowPowerMode =
    params.telemetry !== undefined
      ? params.telemetry.isLowPowerModeEnabled === true
      : params.signals?.lowPowerMode;

  return evaluateBackgroundPowerThrottle({
    thermalState,
    onBatteryPower: params.signals?.onBatteryPower === true,
    ...(params.speedLimit === undefined ? {} : { speedLimit: params.speedLimit }),
    ...(lowPowerMode === undefined ? {} : { lowPowerMode }),
    ...(params.memoryPressure === undefined ? {} : { memoryPressure: params.memoryPressure }),
    ...(params.updatedAt === undefined ? {} : { updatedAt: params.updatedAt }),
  });
}

/**
 * Event-driven powerMonitor + memory-pressure subscription for Chronicle, Spotlight, and background indexers.
 * Subscribes to `thermal-state-change`, `on-battery`, `on-ac`, `speed-limit-change`, and optional
 * OS memory pressure notifications without polling.
 */
export function createIdleTaskPowerThrottleMonitor(params: {
  powerMonitor: IdleTaskPowerMonitor;
  platform?: NodeJS.Platform;
  isLowPowerMode?: () => boolean | undefined;
  getMemoryPressure?: () => IdleTaskMemoryPressureLevel | undefined;
  onMemoryPressure?: (listener: (level: IdleTaskMemoryPressureLevel) => void) => (() => void) | void;
  now?: () => number;
}) {
  const platform = params.platform ?? process.platform;
  const now = params.now ?? (() => Date.now());
  const listeners = new Set<BackgroundPowerThrottleListener>();
  let latestSpeedLimit: number | undefined;
  let batteryOverride: boolean | undefined;
  let thermalOverride: string | undefined;
  let memoryPressureOverride: IdleTaskMemoryPressureLevel | undefined;

  const computeState = (): BackgroundPowerThrottleState => {
    const rawThermal = thermalOverride ?? params.powerMonitor.getCurrentThermalState?.();
    const onBatteryPower = batteryOverride ?? params.powerMonitor.isOnBatteryPower();
    const memoryPressure = memoryPressureOverride ?? params.getMemoryPressure?.();
    return evaluateBackgroundPowerThrottle({
      thermalState: normalizeThermalState(rawThermal, platform),
      onBatteryPower,
      speedLimit: latestSpeedLimit,
      lowPowerMode: params.isLowPowerMode?.(),
      ...(memoryPressure === undefined ? {} : { memoryPressure }),
      updatedAt: now(),
    });
  };

  let currentState = computeState();

  const notify = () => {
    const next = computeState();
    currentState = next;
    for (const listener of listeners) listener(next);
  };

  const onThermalChange = (...args: unknown[]) => {
    const nextThermal =
      typeof args[0] === "string"
        ? args[0]
        : typeof (args[0] as { state?: unknown } | undefined)?.state === "string"
          ? ((args[0] as { state: string }).state)
          : undefined;
    thermalOverride = nextThermal;
    notify();
  };
  const onBattery = () => {
    batteryOverride = true;
    notify();
  };
  const onAc = () => {
    batteryOverride = false;
    notify();
  };
  const onSpeedLimitChange = (...args: unknown[]) => {
    const rawLimit =
      typeof args[0] === "number"
        ? args[0]
        : typeof (args[0] as { limit?: unknown } | undefined)?.limit === "number"
          ? ((args[0] as { limit: number }).limit)
          : undefined;
    if (rawLimit !== undefined && Number.isFinite(rawLimit)) {
      latestSpeedLimit = Math.max(0, Math.min(100, rawLimit));
    }
    notify();
  };

  const events: Array<[string, (...args: unknown[]) => void]> = [
    ["thermal-state-change", onThermalChange],
    ["on-battery", onBattery],
    ["on-ac", onAc],
    ["speed-limit-change", onSpeedLimitChange],
  ];
  for (const [event, handler] of events) {
    params.powerMonitor.on?.(event, handler);
  }

  const disposeMemoryPressure = params.onMemoryPressure?.((level) => {
    memoryPressureOverride = normalizeMemoryPressureLevel(level);
    notify();
  });

  return {
    getState: (): BackgroundPowerThrottleState => currentState,
    setMemoryPressure: (level: IdleTaskMemoryPressureLevel): BackgroundPowerThrottleState => {
      memoryPressureOverride = normalizeMemoryPressureLevel(level);
      notify();
      return currentState;
    },
    refresh: (): BackgroundPowerThrottleState => {
      thermalOverride = undefined;
      batteryOverride = undefined;
      memoryPressureOverride = undefined;
      notify();
      return currentState;
    },
    subscribe(listener: BackgroundPowerThrottleListener): () => void {
      listeners.add(listener);
      listener(currentState);
      return () => {
        listeners.delete(listener);
      };
    },
    dispose(): void {
      for (const [event, handler] of events) {
        if (params.powerMonitor.off) params.powerMonitor.off(event, handler);
        else params.powerMonitor.removeListener?.(event, handler);
      }
      if (typeof disposeMemoryPressure === "function") {
        disposeMemoryPressure();
      }
      listeners.clear();
    },
  };
}

export type IdleTaskPowerThrottleMonitor = ReturnType<typeof createIdleTaskPowerThrottleMonitor>;

export function readIdleTaskSignals(params: {
  powerMonitor: IdleTaskPowerMonitor;
  runningTaskCount: () => number;
  platform?: NodeJS.Platform;
  /** Cached Low Power Mode and screen-lock state, when the main process tracks them. */
  isLowPowerMode?: () => boolean | undefined;
  isScreenLocked?: () => boolean | undefined;
  /** Optional local system telemetry fallback for thermal state and Low Power Mode. */
  getSystemTelemetry?: () => Pick<PlatformSystemTelemetry, "thermalState" | "isLowPowerModeEnabled"> | undefined;
}): IdleTaskSignals {
  const telemetry = params.getSystemTelemetry?.();
  const lowPowerMode =
    params.isLowPowerMode?.() ??
    (telemetry !== undefined ? telemetry.isLowPowerModeEnabled === true : undefined);
  const screenLocked = params.isScreenLocked?.();
  const platform = params.platform ?? process.platform;
  // getCurrentThermalState is a macOS API; elsewhere the state is unknown (never treated as hot).
  const rawPowerMonitorThermal =
    platform === "darwin" ? params.powerMonitor.getCurrentThermalState?.() : undefined;
  const normalizedPowerMonitorThermal = normalizeThermalState(rawPowerMonitorThermal, platform);
  const thermalState =
    normalizedPowerMonitorThermal !== "unknown"
      ? normalizedPowerMonitorThermal
      : normalizeThermalState(telemetry?.thermalState, platform);
  return {
    idleSeconds: Math.max(0, params.powerMonitor.getSystemIdleTime()),
    runningTaskCount: Math.max(0, Math.trunc(params.runningTaskCount())),
    onBatteryPower: params.powerMonitor.isOnBatteryPower(),
    thermalState,
    ...(lowPowerMode === undefined ? {} : { lowPowerMode }),
    ...(screenLocked === undefined ? {} : { screenLocked }),
  };
}

/** Answers the renderer's read of the current signals (IPlatformService.getIdleTaskSignals). */
export function registerIdleTaskSignalsIpc(
  ipcMain: { handle(channel: string, listener: () => Promise<IdleTaskSignals>): void },
  read: () => IdleTaskSignals,
): void {
  ipcMain.handle(PlatformChannels.GetIdleTaskSignals, async () => read());
}

/** Parses `pmset -g` output: Low Power Mode is on when `lowpowermode 1` (or `powermode 1`) is listed. */
export function parseLowPowerMode(pmsetOutput: string): boolean | undefined {
  const match = /^\s*(?:lowpowermode|powermode)\s+(\d)\s*$/mu.exec(pmsetOutput);
  return match ? match[1] === "1" : undefined;
}
