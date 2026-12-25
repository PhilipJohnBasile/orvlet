import "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type {
  IdleTaskSignals,
  IPlatformService,
  PlatformMemoryPressureLevel,
  PlatformSystemTelemetry,
} from "@orvlet/shared";
import { DEFAULT_BACKGROUND_CUSTOM } from "@orvlet/shared/background-activity";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import {
  MEMORY_PRESSURE_HOLD_MS,
  SIGNAL_POLL_MS,
  resolveBackgroundActivityPolicy,
  shouldPauseWorkForBackgroundPolicy,
  shouldThrottleWorkForBackgroundPolicy,
  useBackgroundActivity,
  type BackgroundActivityPolicyState,
} from "../src/hooks/useBackgroundActivity.js";
import { describeBackgroundActivity } from "../src/lib/backgroundActivityLabel.js";
import { useBackgroundActivityStore } from "../src/store/backgroundActivityStore.js";

function nominalTelemetry(
  overrides: Partial<PlatformSystemTelemetry> = {},
): PlatformSystemTelemetry {
  return {
    thermalState: "nominal",
    isLowPowerModeEnabled: false,
    physicalMemoryBytes: 32 * 1024 ** 3,
    availableMemoryBytes: 16 * 1024 ** 3,
    activeProcessorCount: 12,
    ...overrides,
  };
}

test("resolveBackgroundActivityPolicy handles thermal, Low Power Mode, memory pressure, and always preserves foreground work", () => {
  const nominal = resolveBackgroundActivityPolicy("balanced", DEFAULT_BACKGROUND_CUSTOM, {
    onBattery: false,
    lowPowerMode: false,
    screenLocked: false,
    thermalState: "nominal",
    memoryPressure: "normal",
  });
  assert.equal(nominal.paused, false);
  assert.equal(nominal.throttled, false);
  assert.equal(nominal.backoffFactor, 1);
  assert.equal(nominal.refreshMs, 60_000);
  assert.equal(nominal.healthMs, 60_000);
  assert.equal(nominal.preservesForegroundWork, true);
  assert.equal(shouldPauseWorkForBackgroundPolicy(nominal, "background"), false);
  assert.equal(shouldThrottleWorkForBackgroundPolicy(nominal, "background"), false);

  const fairThermal = resolveBackgroundActivityPolicy("balanced", DEFAULT_BACKGROUND_CUSTOM, {
    onBattery: false,
    lowPowerMode: false,
    screenLocked: false,
    thermalState: "fair",
    memoryPressure: "normal",
  });
  assert.equal(fairThermal.paused, false);
  assert.equal(fairThermal.throttled, true);
  assert.equal(fairThermal.backoffFactor, 2);
  assert.equal(fairThermal.refreshMs, 120_000);
  assert.equal(fairThermal.healthMs, 120_000);
  assert.deepEqual(fairThermal.reasons, ["thermal-fair"]);

  const seriousThermal = resolveBackgroundActivityPolicy("performance", DEFAULT_BACKGROUND_CUSTOM, {
    onBattery: false,
    lowPowerMode: false,
    screenLocked: false,
    thermalState: "serious",
    memoryPressure: "normal",
  });
  assert.equal(seriousThermal.paused, true);
  assert.equal(seriousThermal.refreshMs, null);
  assert.equal(seriousThermal.healthMs, null);
  assert.equal(seriousThermal.backoffFactor, 3);
  assert.deepEqual(seriousThermal.reasons, ["thermal-serious"]);
  assert.equal(describeBackgroundActivity(seriousThermal), "Background: Performance");

  const criticalThermal = resolveBackgroundActivityPolicy("balanced", DEFAULT_BACKGROUND_CUSTOM, {
    onBattery: false,
    lowPowerMode: false,
    screenLocked: false,
    thermalState: "critical",
    memoryPressure: "normal",
  });
  assert.equal(criticalThermal.paused, true);
  assert.equal(criticalThermal.backoffFactor, 4);
  assert.deepEqual(criticalThermal.reasons, ["thermal-critical"]);

  const lowPowerBalanced = resolveBackgroundActivityPolicy("balanced", DEFAULT_BACKGROUND_CUSTOM, {
    onBattery: false,
    lowPowerMode: true,
    screenLocked: false,
    thermalState: "nominal",
    memoryPressure: "normal",
  });
  assert.equal(lowPowerBalanced.paused, true);
  assert.equal(lowPowerBalanced.pauseReason, "low-power");
  assert.equal(describeBackgroundActivity(lowPowerBalanced), "Background: Balanced, paused (Low Power Mode)");

  const warningMemory = resolveBackgroundActivityPolicy("balanced", DEFAULT_BACKGROUND_CUSTOM, {
    onBattery: false,
    lowPowerMode: false,
    screenLocked: false,
    thermalState: "nominal",
    memoryPressure: "warning",
  });
  assert.equal(warningMemory.paused, false);
  assert.equal(warningMemory.throttled, true);
  assert.equal(warningMemory.backoffFactor, 2);
  assert.equal(warningMemory.refreshMs, 120_000);
  assert.equal(warningMemory.healthMs, 120_000);
  assert.deepEqual(warningMemory.reasons, ["memory-warning"]);

  const criticalMemory = resolveBackgroundActivityPolicy("performance", DEFAULT_BACKGROUND_CUSTOM, {
    onBattery: false,
    lowPowerMode: true,
    screenLocked: true,
    thermalState: "critical",
    memoryPressure: "critical",
  });
  assert.equal(criticalMemory.paused, true);
  assert.equal(criticalMemory.refreshMs, null);
  assert.equal(criticalMemory.healthMs, null);
  assert.equal(criticalMemory.backoffFactor, 4);
  assert.deepEqual(criticalMemory.reasons, ["thermal-critical", "memory-critical"]);
  assert.equal(criticalMemory.preservesForegroundWork, true);
  assert.equal(shouldPauseWorkForBackgroundPolicy(criticalMemory, "background"), true);
  assert.equal(shouldThrottleWorkForBackgroundPolicy(criticalMemory, "background"), true);
  assert.equal(
    shouldPauseWorkForBackgroundPolicy(criticalMemory, "foreground"),
    false,
    "user-started foreground work is never paused",
  );
  assert.equal(
    shouldThrottleWorkForBackgroundPolicy(criticalMemory, "foreground"),
    false,
    "user-started foreground work is never throttled",
  );
});

test("useBackgroundActivity wires OrvletMac getSystemTelemetry and onMemoryPressure with decay, deduped subscriptions, and leak-free cleanup", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  useBackgroundActivityStore.setState({ profile: "balanced", custom: DEFAULT_BACKGROUND_CUSTOM });

  let telemetry = nominalTelemetry();
  let telemetryReads = 0;
  let pressureSubscriptions = 0;
  let pressureUnsubscribes = 0;
  let emitPressure: ((level: PlatformMemoryPressureLevel) => void) | null = null;

  const platform = {
    getSystemTelemetry: async () => {
      telemetryReads += 1;
      return telemetry;
    },
    onMemoryPressure: (handler: (level: PlatformMemoryPressureLevel) => void) => {
      pressureSubscriptions += 1;
      emitPressure = handler;
      return () => {
        pressureUnsubscribes += 1;
        emitPressure = null;
      };
    },
  } as unknown as IPlatformService;

  let latestA: BackgroundActivityPolicyState | undefined;
  let latestB: BackgroundActivityPolicyState | undefined;
  let rendersA = 0;

  function ConsumerA() {
    rendersA += 1;
    latestA = useBackgroundActivity();
    return null;
  }
  function ConsumerB() {
    latestB = useBackgroundActivity();
    return null;
  }

  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);

  const flushMicrotasks = async () => {
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
  };

  try {
    await act(async () => {
      root.render(
        <PlatformProvider platform={platform}>
          <ConsumerA />
          <ConsumerB />
        </PlatformProvider>,
      );
    });
    await flushMicrotasks();

    assert.equal(pressureSubscriptions, 1, "multiple consumers share one memory pressure subscription");
    assert.equal(telemetryReads, 1, "multiple consumers share one telemetry poll");
    assert.equal(latestA?.paused, false);
    assert.equal(latestA?.refreshMs, 60_000);
    assert.equal(latestB?.refreshMs, 60_000);

    // Identical telemetry snapshot on next poll must not trigger redundant re-renders.
    const rendersBeforeIdlePoll = rendersA;
    t.mock.timers.tick(SIGNAL_POLL_MS);
    await flushMicrotasks();
    assert.equal(telemetryReads, 2);
    assert.equal(rendersA, rendersBeforeIdlePoll, "identical telemetry causes zero re-renders");

    // Memory pressure warning throttles intervals (2x) without pausing foreground work.
    await act(async () => {
      emitPressure?.("warning");
    });
    assert.equal(latestA?.paused, false);
    assert.equal(latestA?.throttled, true);
    assert.equal(latestA?.refreshMs, 120_000);
    assert.equal(latestA?.healthMs, 120_000);
    assert.deepEqual(latestA?.reasons, ["memory-warning"]);
    assert.equal(latestA?.preservesForegroundWork, true);

    // Memory pressure critical pauses periodic background work immediately.
    await act(async () => {
      emitPressure?.("critical");
    });
    assert.equal(latestA?.paused, true);
    assert.equal(latestA?.refreshMs, null);
    assert.equal(latestA?.healthMs, null);
    assert.deepEqual(latestA?.reasons, ["memory-critical"]);
    assert.equal(latestB?.paused, true);

    // After quiet hold window, memory pressure decays cleanly back to normal.
    await act(async () => {
      t.mock.timers.tick(MEMORY_PRESSURE_HOLD_MS);
    });
    await flushMicrotasks();
    assert.equal(latestA?.paused, false);
    assert.equal(latestA?.throttled, false);
    assert.equal(latestA?.refreshMs, 60_000);

    // Thermal serious pauses periodic background work.
    telemetry = nominalTelemetry({ thermalState: "serious" });
    t.mock.timers.tick(SIGNAL_POLL_MS);
    await flushMicrotasks();
    assert.equal(latestA?.paused, true);
    assert.equal(latestA?.refreshMs, null);
    assert.deepEqual(latestA?.reasons, ["thermal-serious"]);

    // Thermal critical keeps background paused with max backoff.
    telemetry = nominalTelemetry({ thermalState: "critical" });
    t.mock.timers.tick(SIGNAL_POLL_MS);
    await flushMicrotasks();
    assert.equal(latestA?.paused, true);
    assert.equal(latestA?.backoffFactor, 4);
    assert.deepEqual(latestA?.reasons, ["thermal-critical"]);

    // Low Power Mode with nominal thermal pauses balanced profile with low-power reason.
    telemetry = nominalTelemetry({ thermalState: "nominal", isLowPowerModeEnabled: true });
    t.mock.timers.tick(SIGNAL_POLL_MS);
    await flushMicrotasks();
    assert.equal(latestA?.paused, true);
    assert.equal(latestA?.pauseReason, "low-power");
    assert.deepEqual(latestA?.reasons, ["low-power"]);
    assert.equal(latestA?.preservesForegroundWork, true);
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }

  assert.equal(pressureUnsubscribes, 1, "unmounting last consumer disposes memory pressure listener");
  const readsAfterUnmount = telemetryReads;
  t.mock.timers.tick(SIGNAL_POLL_MS * 3);
  await flushMicrotasks();
  assert.equal(telemetryReads, readsAfterUnmount, "no polling occurs after unmount");
});

test("useBackgroundActivity falls back cleanly to getIdleTaskSignals when getSystemTelemetry is absent or fails", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  useBackgroundActivityStore.setState({ profile: "battery-saver", custom: DEFAULT_BACKGROUND_CUSTOM });

  let idleSignal: IdleTaskSignals = {
    idleSeconds: 5,
    runningTaskCount: 0,
    onBatteryPower: true,
    thermalState: "nominal",
    lowPowerMode: false,
    screenLocked: false,
  };

  const electronFallbackPlatform = {
    getSystemTelemetry: async () => {
      throw new Error("telemetry unavailable");
    },
    getIdleTaskSignals: async () => idleSignal,
  } as unknown as IPlatformService;

  let latest: BackgroundActivityPolicyState | undefined;
  function Probe() {
    latest = useBackgroundActivity();
    return null;
  }

  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);

  const flushMicrotasks = async () => {
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
  };

  try {
    await act(async () => {
      root.render(
        <PlatformProvider platform={electronFallbackPlatform}>
          <Probe />
        </PlatformProvider>,
      );
    });
    await flushMicrotasks();

    assert.equal(latest?.paused, true);
    assert.equal(latest?.pauseReason, "battery");
    assert.deepEqual(latest?.reasons, ["battery"]);

    idleSignal = {
      idleSeconds: 5,
      runningTaskCount: 0,
      onBatteryPower: false,
      thermalState: "serious",
      lowPowerMode: false,
      screenLocked: false,
    };
    t.mock.timers.tick(SIGNAL_POLL_MS);
    await flushMicrotasks();

    assert.equal(latest?.paused, true);
    assert.deepEqual(latest?.reasons, ["thermal-serious"]);
    assert.equal(latest?.preservesForegroundWork, true);
  } finally {
    await act(async () => root.unmount());
    container.remove();
    useBackgroundActivityStore.setState({ profile: "balanced", custom: DEFAULT_BACKGROUND_CUSTOM });
  }
});
