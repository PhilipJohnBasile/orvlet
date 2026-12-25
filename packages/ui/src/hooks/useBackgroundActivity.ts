// The current background activity state (specs/background-activity.md): the chosen profile resolved against
// this Mac's power, thermal, and memory-pressure signals. Periodic refreshes and health checks use
// `refreshMs` and `healthMs` and stop while `paused`. User-started foreground work (running agent turns
// and explicit user actions) is never paused or throttled.
import type {
  IPlatformService,
  PlatformMemoryPressureLevel,
  PlatformSystemTelemetry,
} from "@orvlet/shared";
import {
  BACKGROUND_INTERVAL_LIMITS,
  resolveBackgroundActivity,
  type BackgroundActivityState,
  type BackgroundCustomSettings,
  type BackgroundProfile,
} from "@orvlet/shared/background-activity";
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useBackgroundActivityStore } from "@/store/backgroundActivityStore.js";

const SIGNAL_POLL_MS = 15_000;
const DEFAULT_REFRESH_MS = 60_000;
const MEMORY_PRESSURE_HOLD_MS = 60_000;
const MAX_BACKGROUND_INTERVAL_MS = BACKGROUND_INTERVAL_LIMITS.max * 1000;

export type BackgroundThermalState = PlatformSystemTelemetry["thermalState"];
export type BackgroundMemoryPressureLevel = "normal" | PlatformMemoryPressureLevel;
export type BackgroundTelemetryReason =
  | "battery"
  | "low-power"
  | "locked"
  | "thermal-fair"
  | "thermal-serious"
  | "thermal-critical"
  | "memory-warning"
  | "memory-critical";

export interface BackgroundRuntimeSignals {
  onBattery: boolean;
  lowPowerMode: boolean;
  screenLocked: boolean;
  thermalState: BackgroundThermalState;
  memoryPressure: BackgroundMemoryPressureLevel;
}

export interface BackgroundActivityPolicyState extends BackgroundActivityState {
  /** True when periodic background polling is slowed or paused by local power, thermal, or memory pressure. */
  throttled: boolean;
  /** Interval multiplier applied to periodic background checks (1 when nominal). */
  backoffFactor: number;
  /** Local hardware/power telemetry reasons affecting periodic background work. */
  reasons: readonly BackgroundTelemetryReason[];
  /** User-started foreground turns and actions are always preserved. */
  preservesForegroundWork: true;
}

const VALID_THERMAL_STATES: readonly BackgroundThermalState[] = [
  "unknown",
  "nominal",
  "fair",
  "serious",
  "critical",
];

const DEFAULT_RUNTIME_SIGNALS: BackgroundRuntimeSignals = Object.freeze({
  onBattery: false,
  lowPowerMode: false,
  screenLocked: false,
  thermalState: "unknown",
  memoryPressure: "normal",
});

export function normalizeBackgroundThermalState(raw: unknown): BackgroundThermalState {
  return typeof raw === "string" && (VALID_THERMAL_STATES as readonly string[]).includes(raw)
    ? (raw as BackgroundThermalState)
    : "unknown";
}

export function normalizeBackgroundMemoryPressure(raw: unknown): BackgroundMemoryPressureLevel {
  return raw === "warning" || raw === "critical" ? raw : "normal";
}

function runtimeSignalsEqual(a: BackgroundRuntimeSignals, b: BackgroundRuntimeSignals): boolean {
  return (
    a.onBattery === b.onBattery &&
    a.lowPowerMode === b.lowPowerMode &&
    a.screenLocked === b.screenLocked &&
    a.thermalState === b.thermalState &&
    a.memoryPressure === b.memoryPressure
  );
}

/**
 * Resolves user profile + live local power/thermal/memory telemetry into a periodic background
 * throttle/pause policy. Never pauses or throttles user-started foreground work.
 */
export function resolveBackgroundActivityPolicy(
  profile: BackgroundProfile,
  custom: BackgroundCustomSettings,
  signals: BackgroundRuntimeSignals,
): BackgroundActivityPolicyState {
  const base = resolveBackgroundActivity(profile, custom, {
    onBattery: signals.onBattery,
    lowPowerMode: signals.lowPowerMode,
    screenLocked: signals.screenLocked,
  });

  const reasons: BackgroundTelemetryReason[] = [];
  let shouldPause = base.paused;
  let backoffFactor = 1;

  if (base.pauseReason === "locked") {
    reasons.push("locked");
  } else if (base.pauseReason === "low-power") {
    backoffFactor = Math.max(backoffFactor, 3);
    reasons.push("low-power");
  } else if (base.pauseReason === "battery") {
    backoffFactor = Math.max(backoffFactor, 2);
    reasons.push("battery");
  }

  if (signals.thermalState === "critical") {
    shouldPause = true;
    backoffFactor = Math.max(backoffFactor, 4);
    reasons.push("thermal-critical");
  } else if (signals.thermalState === "serious") {
    shouldPause = true;
    backoffFactor = Math.max(backoffFactor, 3);
    reasons.push("thermal-serious");
  } else if (signals.thermalState === "fair") {
    backoffFactor = Math.max(backoffFactor, 2);
    reasons.push("thermal-fair");
  }

  if (signals.memoryPressure === "critical") {
    shouldPause = true;
    backoffFactor = Math.max(backoffFactor, 4);
    reasons.push("memory-critical");
  } else if (signals.memoryPressure === "warning") {
    backoffFactor = Math.max(backoffFactor, 2);
    reasons.push("memory-warning");
  }

  if (shouldPause) {
    return {
      profile: base.profile,
      refreshMs: null,
      healthMs: null,
      paused: true,
      ...(base.pauseReason ? { pauseReason: base.pauseReason } : {}),
      throttled: true,
      backoffFactor,
      reasons,
      preservesForegroundWork: true,
    };
  }

  if (backoffFactor > 1) {
    return {
      profile: base.profile,
      refreshMs:
        base.refreshMs === null
          ? null
          : Math.min(MAX_BACKGROUND_INTERVAL_MS, base.refreshMs * backoffFactor),
      healthMs:
        base.healthMs === null
          ? null
          : Math.min(MAX_BACKGROUND_INTERVAL_MS, base.healthMs * backoffFactor),
      paused: false,
      throttled: true,
      backoffFactor,
      reasons,
      preservesForegroundWork: true,
    };
  }

  return {
    ...base,
    throttled: false,
    backoffFactor: 1,
    reasons,
    preservesForegroundWork: true,
  };
}

/** Background policy only governs periodic background work; foreground work is never paused. */
export function shouldPauseWorkForBackgroundPolicy(
  state: BackgroundActivityPolicyState,
  workKind: "background" | "foreground",
): boolean {
  return workKind === "background" && state.paused;
}

/** Background policy only throttles periodic background work; foreground work is never throttled. */
export function shouldThrottleWorkForBackgroundPolicy(
  state: BackgroundActivityPolicyState,
  workKind: "background" | "foreground",
): boolean {
  return workKind === "background" && (state.paused || state.throttled);
}

type SignalsListener = (signals: BackgroundRuntimeSignals) => void;

interface PlatformBackgroundSignalMonitor {
  getSnapshot(): BackgroundRuntimeSignals;
  subscribe(listener: SignalsListener): () => void;
}

const platformMonitors = new WeakMap<IPlatformService, PlatformBackgroundSignalMonitor>();

function getOrCreatePlatformSignalMonitor(
  platform: IPlatformService,
): PlatformBackgroundSignalMonitor {
  const existing = platformMonitors.get(platform);
  if (existing) return existing;

  const listeners = new Set<SignalsListener>();
  let current: BackgroundRuntimeSignals = DEFAULT_RUNTIME_SIGNALS;
  let pollTimer: ReturnType<typeof globalThis.setInterval> | undefined;
  let pressureDecayTimer: ReturnType<typeof globalThis.setTimeout> | undefined;
  let unsubscribeMemoryPressure: (() => void) | undefined;
  let inFlight = false;
  let disposed = false;

  const publish = (next: BackgroundRuntimeSignals) => {
    if (disposed || runtimeSignalsEqual(current, next)) return;
    current = next;
    for (const listener of listeners) {
      listener(current);
    }
  };

  const poll = () => {
    if (disposed || inFlight) return;
    const readTelemetry = platform.getSystemTelemetry;
    const readIdle = platform.getIdleTaskSignals;
    if (!readTelemetry && !readIdle) return;

    inFlight = true;
    const telemetryPromise = readTelemetry
      ? Promise.resolve().then(() => readTelemetry())
      : Promise.resolve<PlatformSystemTelemetry | undefined>(undefined);
    const idlePromise = readIdle
      ? Promise.resolve().then(() => readIdle())
      : Promise.resolve(undefined);

    void Promise.allSettled([telemetryPromise, idlePromise])
      .then(([telemetryResult, idleResult]) => {
        if (disposed) return;
        const telemetry =
          telemetryResult.status === "fulfilled" && telemetryResult.value
            ? telemetryResult.value
            : undefined;
        const idle =
          idleResult.status === "fulfilled" && idleResult.value ? idleResult.value : undefined;

        if (!telemetry && !idle) return;

        const telemetryThermal = telemetry
          ? normalizeBackgroundThermalState(telemetry.thermalState)
          : "unknown";
        const idleThermal = idle ? normalizeBackgroundThermalState(idle.thermalState) : "unknown";
        const thermalState =
          telemetry && telemetryThermal !== "unknown"
            ? telemetryThermal
            : idle
              ? idleThermal
              : telemetryThermal;

        const lowPowerMode = telemetry
          ? telemetry.isLowPowerModeEnabled === true
          : idle
            ? idle.lowPowerMode === true
            : current.lowPowerMode;

        publish({
          onBattery: idle ? idle.onBatteryPower === true : current.onBattery,
          lowPowerMode,
          screenLocked: idle ? idle.screenLocked === true : current.screenLocked,
          thermalState,
          memoryPressure: current.memoryPressure,
        });
      })
      .finally(() => {
        inFlight = false;
      });
  };

  const start = () => {
    if (typeof platform.onMemoryPressure === "function") {
      unsubscribeMemoryPressure = platform.onMemoryPressure((rawLevel) => {
        if (disposed) return;
        const level = normalizeBackgroundMemoryPressure(rawLevel);
        if (pressureDecayTimer !== undefined) {
          globalThis.clearTimeout(pressureDecayTimer);
          pressureDecayTimer = undefined;
        }
        publish({ ...current, memoryPressure: level });
        if (level !== "normal") {
          pressureDecayTimer = globalThis.setTimeout(() => {
            pressureDecayTimer = undefined;
            if (disposed) return;
            publish({ ...current, memoryPressure: "normal" });
          }, MEMORY_PRESSURE_HOLD_MS);
        }
      });
    }

    if (platform.getSystemTelemetry || platform.getIdleTaskSignals) {
      poll();
      pollTimer = globalThis.setInterval(poll, SIGNAL_POLL_MS);
    }
  };

  const dispose = () => {
    disposed = true;
    if (pollTimer !== undefined) {
      globalThis.clearInterval(pollTimer);
      pollTimer = undefined;
    }
    if (pressureDecayTimer !== undefined) {
      globalThis.clearTimeout(pressureDecayTimer);
      pressureDecayTimer = undefined;
    }
    unsubscribeMemoryPressure?.();
    unsubscribeMemoryPressure = undefined;
    platformMonitors.delete(platform);
  };

  start();

  const monitor: PlatformBackgroundSignalMonitor = {
    getSnapshot: () => current,
    subscribe(listener: SignalsListener): () => void {
      listeners.add(listener);
      listener(current);
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) {
          dispose();
        }
      };
    },
  };

  platformMonitors.set(platform, monitor);
  return monitor;
}

export function useBackgroundActivity(): BackgroundActivityPolicyState {
  const platform = useOptionalPlatform();
  const profile = useBackgroundActivityStore((state) => state.profile);
  const custom = useBackgroundActivityStore((state) => state.custom);
  const [signals, setSignals] = useState<BackgroundRuntimeSignals>(DEFAULT_RUNTIME_SIGNALS);

  useEffect(() => {
    if (!platform) {
      setSignals((current) =>
        runtimeSignalsEqual(current, DEFAULT_RUNTIME_SIGNALS) ? current : DEFAULT_RUNTIME_SIGNALS,
      );
      return;
    }
    const monitor = getOrCreatePlatformSignalMonitor(platform);
    return monitor.subscribe((next) => {
      setSignals((current) => (runtimeSignalsEqual(current, next) ? current : next));
    });
  }, [platform]);

  return useMemo(
    () => resolveBackgroundActivityPolicy(profile, custom, signals),
    [profile, custom, signals],
  );
}

function readDocumentVisible(): boolean {
  return typeof document === "undefined" || document.visibilityState !== "hidden";
}

function subscribeDocumentVisibility(onChange: () => void): () => void {
  if (typeof document === "undefined") return () => {};
  document.addEventListener("visibilitychange", onChange);
  return () => document.removeEventListener("visibilitychange", onChange);
}

/**
 * Whether this window's document is visible. Periodic UI work stops while it is hidden (minimized,
 * another space, or covered by a full-screen window) and catches up when it becomes visible again.
 */
export function useDocumentVisible(): boolean {
  return useSyncExternalStore(subscribeDocumentVisibility, readDocumentVisible, () => true);
}

export interface BackgroundTickerOptions {
  /**
   * "background" (default): periodic background work; it also stops while the background activity
   * policy is paused. "foreground": a clock for user-started work (an elapsed time); the policy never
   * pauses it. Both stop while the document is hidden.
   */
  kind?: "background" | "foreground";
  /** Also call once when the ticker first starts (by default only when it resumes). */
  leading?: boolean;
  /** A change restarts the ticker and, once it has started, calls `callback` at once. */
  restartKey?: string | number;
}

/**
 * The shared ticker for periodic UI chrome (specs/background-activity.md). Calls `callback` every
 * `intervalMs` while the document is visible and, for background work, while the policy is not
 * paused; `intervalMs` null stops it. When it resumes after a stop it calls `callback` at once so
 * the view catches up. The latest `callback` is used without restarting the timer.
 */
export function useBackgroundTicker(
  callback: () => void,
  intervalMs: number | null,
  options: BackgroundTickerOptions = {},
): void {
  const { kind = "background", leading = false, restartKey } = options;
  const visible = useDocumentVisible();
  const policy = useBackgroundActivity();
  const latest = useRef(callback);
  const startedRef = useRef(false);
  useEffect(() => {
    latest.current = callback;
  });
  const active =
    visible &&
    intervalMs !== null &&
    intervalMs > 0 &&
    !(kind === "background" && policy.paused);
  useEffect(() => {
    if (!active || intervalMs === null) return undefined;
    if (leading || startedRef.current) latest.current();
    startedRef.current = true;
    const timer = globalThis.setInterval(() => latest.current(), intervalMs);
    return () => globalThis.clearInterval(timer);
  }, [active, intervalMs, leading, restartKey]);
}

export { DEFAULT_REFRESH_MS, MEMORY_PRESSURE_HOLD_MS, SIGNAL_POLL_MS };
