// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --experimental-test-module-mocks --test packages/ui/test/engineHybridAcceleratorRow.test.tsx
import "./domGlobals.js";
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type {
  OrvletHybridAccelerationPreferences,
  OrvletHybridAccelerationStatus,
} from "@orvlet/shared/orvlet-engine";

const settingsValue: { orvletEngineHybridAcceleration?: OrvletHybridAccelerationPreferences } = {};
const settingUpdates: Array<{ orvletEngineHybridAcceleration?: OrvletHybridAccelerationPreferences }> = [];

mock.module(new URL("../src/hooks/useSettingService.ts", import.meta.url), {
  namedExports: {
    ...await import("../src/hooks/useSettingService.js"),
    useSettings: () => ({
      settings: settingsValue,
      update: async (patch: { orvletEngineHybridAcceleration?: OrvletHybridAccelerationPreferences }) => {
        settingUpdates.push(patch);
        settingsValue.orvletEngineHybridAcceleration = patch.orvletEngineHybridAcceleration;
      },
    }),
    useOptionalSettingsSnapshot: () => settingsValue,
    useOptionalSettingsUpdate: () => async () => undefined,
    useRecentProjects: () => ({ projects: [], setProjects: () => undefined }),
  },
});

const { EngineHybridAcceleratorRow } = await import(
  "../src/settings/local-models/EngineHybridAcceleratorRow.js"
);

const pause = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
const q = (id: string) => document.querySelector(`[data-testid="${id}"]`) as HTMLElement | null;

test("renders hybrid ANE+GPU controls, live M6/FP8/GQA/keep-alive telemetry, and persists toggles", async () => {
  settingsValue.orvletEngineHybridAcceleration = undefined;
  settingUpdates.length = 0;

  const status: OrvletHybridAccelerationStatus = {
    chipFamily: "m6",
    hasNativeFP8TensorOps: true,
    aneAvailable: true,
    mode: "auto",
    fp8ValueIsland: true,
    qkScratchpadCoalescing: true,
    splitDecodeGpuKeepAlive: true,
    active: true,
    fp8VBytesSaved: 134_217_728,
    gqaReadReduction: 8,
    keepAliveActive: false,
    keepAliveSuppressedReason: "on-battery",
    pairedSpeedupRatio: 1.19,
    contentionGateReason: "admitted: paired ANE+GPU achieved 1.19x (>= 1.03x threshold)",
  };

  const host = document.getElementById("root")!;
  const root = createRoot(host);
  await act(async () => {
    root.render(<EngineHybridAcceleratorRow status={status} />);
  });
  await pause();

  const statusBlock = q("engine-hybrid-accelerator-status");
  assert.ok(statusBlock, "live hardware/telemetry summary renders");
  const text = statusBlock.textContent ?? "";
  assert.match(text, /Apple M6 \(native FP8, ANE ready\)/u);
  assert.match(text, /Active \(1\.19×\)/u);
  assert.match(text, /8× shared/u);
  assert.match(text, /Suppressed \(on battery\)/u);

  const contentionReason = q("engine-hybrid-contention-reason")?.textContent ?? "";
  assert.match(contentionReason, /1\.19x/u);

  const fp8Toggle = q("engine-hybrid-fp8-value-island-toggle") as HTMLButtonElement;
  const qkToggle = q("engine-hybrid-qk-scratchpad-toggle") as HTMLButtonElement;
  const keepAliveToggle = q("engine-hybrid-keep-alive-toggle") as HTMLButtonElement;
  assert.equal(fp8Toggle.getAttribute("aria-checked"), "true");
  assert.equal(qkToggle.getAttribute("aria-checked"), "true");
  assert.equal(keepAliveToggle.getAttribute("aria-checked"), "true");

  // Toggle FP8 Value Island off
  await act(async () => { fp8Toggle.click(); });
  await pause();
  assert.deepEqual(settingUpdates[0], {
    orvletEngineHybridAcceleration: {
      mode: "auto",
      fp8ValueIsland: false,
      qkScratchpadCoalescing: true,
      splitDecodeGpuKeepAlive: true,
    },
  });

  // Re-render to reflect updated settings, then toggle keep-alive off
  await act(async () => {
    root.render(<EngineHybridAcceleratorRow status={status} />);
  });
  await pause();
  await act(async () => { keepAliveToggle.click(); });
  await pause();
  assert.deepEqual(settingUpdates[1], {
    orvletEngineHybridAcceleration: {
      mode: "auto",
      fp8ValueIsland: false,
      qkScratchpadCoalescing: true,
      splitDecodeGpuKeepAlive: false,
    },
  });

  await act(async () => { root.unmount(); });
});

test("renders calm idle hint when engine status is absent", async () => {
  const host = document.getElementById("root")!;
  const root = createRoot(host);
  await act(async () => {
    root.render(<EngineHybridAcceleratorRow status={null} />);
  });
  await pause();

  const hint = q("engine-hybrid-accelerator-idle-hint");
  assert.ok(hint);
  assert.match(hint.textContent ?? "", /Start Orvlet Engine/u);
  assert.equal(q("engine-hybrid-accelerator-status"), null);

  await act(async () => { root.unmount(); });
});
