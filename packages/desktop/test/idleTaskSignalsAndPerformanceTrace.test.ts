// Pure-CPU verification for MAC-12: idleTaskSignals thermal/Low-Power/memory-pressure alignment
// and privacy-safe structured lifecycle trace events in desktopPerformanceTrace.
// Run:
//   node --import tsx --experimental-test-module-mocks --test packages/desktop/test/idleTaskSignalsAndPerformanceTrace.test.ts
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { mock, test } from "node:test";
import { idleTaskSignalsSchema } from "@orvlet/shared";
import {
  createIdleTaskPowerThrottleMonitor,
  evaluateBackgroundPowerThrottle,
  evaluateIdleTaskSignalsThrottle,
  normalizeMemoryPressureLevel,
  readIdleTaskSignals,
  type BackgroundPowerThrottleState,
  type IdleTaskMemoryPressureLevel,
} from "../src/main/idleTaskSignals.js";

class FakePowerMonitor {
  private readonly listeners = new Map<string, Set<(...args: unknown[]) => void>>();
  idleTime = 15;
  onBattery = false;
  thermal = "nominal";

  getSystemIdleTime() {
    return this.idleTime;
  }
  isOnBatteryPower() {
    return this.onBattery;
  }
  getCurrentThermalState() {
    return this.thermal;
  }
  on(event: string, listener: (...args: unknown[]) => void) {
    let set = this.listeners.get(event);
    if (!set) {
      set = new Set();
      this.listeners.set(event, set);
    }
    set.add(listener);
  }
  off(event: string, listener: (...args: unknown[]) => void) {
    this.listeners.get(event)?.delete(listener);
  }
  emit(event: string, ...args: unknown[]) {
    for (const cb of this.listeners.get(event) ?? []) cb(...args);
  }
  listenerCount(event: string) {
    return this.listeners.get(event)?.size ?? 0;
  }
}

test("idleTaskSignals aligns thermal, Low Power Mode, and memory pressure into consistent throttle/pause states", () => {
  assert.equal(normalizeMemoryPressureLevel("warning"), "warning");
  assert.equal(normalizeMemoryPressureLevel("critical"), "critical");
  assert.equal(normalizeMemoryPressureLevel("normal"), "normal");
  assert.equal(normalizeMemoryPressureLevel("unexpected"), "normal");

  const warning = evaluateBackgroundPowerThrottle({
    thermalState: "nominal",
    onBatteryPower: false,
    memoryPressure: "warning",
    updatedAt: 100,
  });
  assert.equal(warning.shouldPauseBackground, false);
  assert.equal(warning.backoffFactor, 2);
  assert.equal(warning.memoryPressure, "warning");
  assert.deepEqual(warning.reasons, ["memory-pressure-warning"]);

  const critical = evaluateBackgroundPowerThrottle({
    thermalState: "nominal",
    onBatteryPower: false,
    memoryPressure: "critical",
    updatedAt: 101,
  });
  assert.equal(critical.shouldPauseBackground, true);
  assert.equal(critical.backoffFactor, 4);
  assert.equal(critical.memoryPressure, "critical");
  assert.deepEqual(critical.reasons, ["memory-pressure-critical"]);

  const aligned = evaluateIdleTaskSignalsThrottle({
    signals: { onBatteryPower: true, thermalState: "unknown", lowPowerMode: false },
    telemetry: { thermalState: "serious", isLowPowerModeEnabled: true },
    memoryPressure: "warning",
    platform: "darwin",
    updatedAt: 200,
  });
  assert.equal(aligned.shouldPauseBackground, true);
  assert.equal(aligned.backoffFactor, 3);
  assert.equal(aligned.thermalState, "serious");
  assert.equal(aligned.lowPowerMode, true);
  assert.equal(aligned.memoryPressure, "warning");
  assert.deepEqual(aligned.reasons, [
    "thermal-serious",
    "low-power-mode",
    "memory-pressure-warning",
    "on-battery",
  ]);
});

test("createIdleTaskPowerThrottleMonitor reacts to memory pressure and disposes all listeners cleanly", () => {
  const powerMonitor = new FakePowerMonitor();
  let memoryListener: ((level: IdleTaskMemoryPressureLevel) => void) | null = null;
  let memoryDisposed = 0;
  let clock = 5_000;

  const monitor = createIdleTaskPowerThrottleMonitor({
    powerMonitor,
    platform: "darwin",
    isLowPowerMode: () => false,
    getMemoryPressure: () => "normal",
    onMemoryPressure: (listener) => {
      memoryListener = listener;
      return () => {
        memoryDisposed += 1;
        memoryListener = null;
      };
    },
    now: () => ++clock,
  });

  const observed: BackgroundPowerThrottleState[] = [];
  const unsubscribe = monitor.subscribe((state) => observed.push(state));

  assert.equal(observed.at(-1)?.shouldPauseBackground, false);
  assert.equal(observed.at(-1)?.memoryPressure, "normal");

  memoryListener?.("warning");
  assert.equal(observed.at(-1)?.shouldPauseBackground, false);
  assert.equal(observed.at(-1)?.backoffFactor, 2);
  assert.ok(observed.at(-1)?.reasons.includes("memory-pressure-warning"));

  memoryListener?.("critical");
  assert.equal(observed.at(-1)?.shouldPauseBackground, true);
  assert.equal(observed.at(-1)?.backoffFactor, 4);
  assert.ok(observed.at(-1)?.reasons.includes("memory-pressure-critical"));

  monitor.refresh();
  assert.equal(observed.at(-1)?.shouldPauseBackground, false);
  assert.equal(observed.at(-1)?.memoryPressure, "normal");

  monitor.setMemoryPressure("critical");
  assert.equal(observed.at(-1)?.shouldPauseBackground, true);

  unsubscribe();
  monitor.dispose();
  assert.equal(memoryDisposed, 1);
  assert.equal(powerMonitor.listenerCount("thermal-state-change"), 0);
  assert.equal(powerMonitor.listenerCount("speed-limit-change"), 0);
});

test("readIdleTaskSignals uses optional telemetry fallback while preserving strict idleTaskSignalsSchema", () => {
  const powerMonitor = new FakePowerMonitor();
  powerMonitor.thermal = "unknown";

  const signals = readIdleTaskSignals({
    powerMonitor,
    runningTaskCount: () => 2,
    platform: "darwin",
    getSystemTelemetry: () => ({
      thermalState: "serious",
      isLowPowerModeEnabled: true,
    }),
  });

  assert.equal(signals.thermalState, "serious");
  assert.equal(signals.lowPowerMode, true);
  assert.equal(idleTaskSignalsSchema.safeParse(signals).success, true);
});

test("desktopPerformanceTrace records privacy-safe lifecycle markers and strips PII, paths, and prompts", async () => {
  const startedConfigs: Array<Record<string, unknown>> = [];
  mock.module("electron", {
    namedExports: {
      app: { getPath: () => tmpdir() },
      BrowserWindow: {
        getFocusedWindow: () => null,
        getAllWindows: () => [],
      },
      contentTracing: {
        startRecording: async (config: Record<string, unknown>) => {
          startedConfigs.push(config);
        },
        stopRecording: async () => {},
      },
      dialog: {
        showSaveDialog: async () => ({ canceled: true }),
      },
      ipcMain: {
        handle: () => undefined,
      },
    },
  });

  const {
    LIFECYCLE_TRACE_EVENTS,
    createLifecycleTraceRecorder,
    createNativePerformanceTracePorts,
    getDesktopLifecycleTraceSnapshot,
    getDesktopLifecycleTraceSummary,
    isLifecycleTraceEventName,
    recordDesktopLifecycleTraceEvent,
    resetDesktopLifecycleTraceForTesting,
    sanitizeLifecycleTraceAttributes,
  } = await import("../src/main/desktopPerformanceTrace.js");

  assert.deepEqual(LIFECYCLE_TRACE_EVENTS, [
    "appLaunch",
    "hostReady",
    "firstThemedPaint",
    "panelPresent",
    "hostRecovery",
  ]);
  assert.equal(isLifecycleTraceEventName("appLaunch"), true);
  assert.equal(isLifecycleTraceEventName("unknownMarker"), false);

  // Privacy sanitization strips paths, prompts, emails, URLs, tokens, and free-form strings.
  const sanitized = sanitizeLifecycleTraceAttributes({
    shell: "electron",
    phase: "end",
    durationMs: 42.4,
    attempt: 2,
    generation: 3,
    recovered: true,
    theme: "dim",
    panelKind: "main",
    reasonCode: "host-exit",
    path: "/Users/alice/private/repo",
    prompt: "summarize my private API key sk-secret-123",
    email: "alice@example.com",
    url: "https://internal.corp/secret?token=abc",
    errorMessage: "ENOENT /Users/alice/.ssh/id_ed25519",
  });
  assert.deepEqual(sanitized, {
    shell: "electron",
    phase: "end",
    durationMs: 42,
    attempt: 2,
    generation: 3,
    recovered: true,
    theme: "dim",
    panelKind: "main",
    reasonCode: "host-exit",
  });
  const serializedSanitized = JSON.stringify(sanitized);
  assert.doesNotMatch(serializedSanitized, /alice|secret|ssh|internal\.corp|sk-/u);

  // Invalid enum values or negative numbers are dropped cleanly.
  assert.equal(
    sanitizeLifecycleTraceAttributes({
      shell: "/Users/alice",
      reasonCode: "prompt leaked here",
      durationMs: -5,
      attempt: Number.NaN,
    }),
    undefined,
  );

  // Full lifecycle sequence with deterministic clock and bounded ring buffer.
  let epoch = 1_700_000_000_000;
  let mono = 100;
  const observedMarks: string[] = [];
  const originalMark = performance.mark.bind(performance);
  performance.mark = ((name: string, options?: PerformanceMarkOptions) => {
    observedMarks.push(name);
    return originalMark(name, options);
  }) as typeof performance.mark;

  try {
    const recorder = createLifecycleTraceRecorder({
      maxEvents: 4,
      now: () => epoch,
      monotonicNow: () => mono,
    });

    const r1 = recorder.record("appLaunch", { shell: "electron", reasonCode: "cold-start" });
    epoch += 85;
    mono += 85;
    const r2 = recorder.record("hostReady", { shell: "electron", generation: 1, durationMs: 85 });
    epoch += 35;
    mono += 35;
    const r3 = recorder.record("firstThemedPaint", { shell: "electron", theme: "dim", durationMs: 120 });
    epoch += 15;
    mono += 15;
    const r4 = recorder.record("panelPresent", { shell: "electron", panelKind: "main", durationMs: 135 });
    epoch += 200;
    mono += 200;
    const r5 = recorder.record("hostRecovery", {
      shell: "electron",
      attempt: 1,
      generation: 2,
      recovered: true,
      reasonCode: "host-exit",
      // Extra hostile fields cast through unknown must never enter the stored record.
      ...({ path: "/Users/bob/secret.txt", prompt: "do not store me" } as Record<string, unknown>),
    });

    assert.equal(r1?.sinceLaunchMs, 0);
    assert.equal(r2?.sinceLaunchMs, 85);
    assert.equal(r3?.sinceLaunchMs, 120);
    assert.equal(r4?.sinceLaunchMs, 135);
    assert.equal(r5?.sinceLaunchMs, 335);
    assert.equal(recorder.record("invalid" as never), null);

    // Bounded ring buffer (maxEvents = 4) evicted r1 and kept r2..r5.
    const snapshot = recorder.snapshot();
    assert.equal(snapshot.length, 4);
    assert.deepEqual(
      snapshot.map((entry) => entry.event),
      ["hostReady", "firstThemedPaint", "panelPresent", "hostRecovery"],
    );
    assert.doesNotMatch(JSON.stringify(snapshot), /bob|secret\.txt|do not store me/u);

    const summary = recorder.summary();
    assert.equal(summary.count, 4);
    assert.equal(summary.droppedCount, 1);
    assert.equal(summary.recoveryCount, 1);
    assert.deepEqual(summary.milestonesMs, {
      appLaunch: 0,
      hostReady: 85,
      firstThemedPaint: 120,
      panelPresent: 135,
      hostRecovery: 335,
    });

    assert.equal(recorder.latest("hostRecovery")?.seq, 5);
    assert.deepEqual(observedMarks, [
      "orvlet:lifecycle:appLaunch",
      "orvlet:lifecycle:hostReady",
      "orvlet:lifecycle:firstThemedPaint",
      "orvlet:lifecycle:panelPresent",
      "orvlet:lifecycle:hostRecovery",
    ]);

    // Module-level helper works cleanly and resets cleanly.
    resetDesktopLifecycleTraceForTesting();
    recordDesktopLifecycleTraceEvent("appLaunch", { shell: "orvlet-mac", reasonCode: "warm-start" });
    recordDesktopLifecycleTraceEvent("firstThemedPaint", { shell: "orvlet-mac", theme: "dark" });
    assert.equal(getDesktopLifecycleTraceSnapshot().length, 2);
    assert.equal(getDesktopLifecycleTraceSummary().count, 2);
    resetDesktopLifecycleTraceForTesting();
    assert.equal(getDesktopLifecycleTraceSnapshot().length, 0);
  } finally {
    performance.mark = originalMark;
  }

  // Native trace ports include blink.user_timing so Chromium contentTracing captures lifecycle marks.
  const ports = createNativePerformanceTracePorts({
    recoveryDirectory: tmpdir(),
    changed: () => undefined,
    logger: { warn: () => undefined },
  });
  await ports.startRecording();
  assert.equal(startedConfigs.length, 1);
  const categories = startedConfigs[0]?.included_categories as string[];
  assert.ok(Array.isArray(categories) && categories.includes("blink.user_timing"));
  assert.ok(categories.includes("electron"));
});
