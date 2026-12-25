// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Row 3406: the Local Host council channel samples power/thermal telemetry on watch and attaches the latest real sample to snapshots.
import assert from "node:assert/strict";
import test from "node:test";
import { createLocalHostCouncilChannelService } from "@orvlet/services/council-runtime";
import type { MacOsPowerThermalAdapter } from "@orvlet/services/system/macOsPowerThermalAdapter";

function fakeAdapter(samples: Array<{ powerSource: "ac" | "battery"; batteryPercent: number }>): MacOsPowerThermalAdapter {
  let index = 0;
  return {
    async sample(params: { profile: "performance" | "balanced" | "quiet" | "overnight" }) {
      const next = samples[Math.min(index++, samples.length - 1)]!;
      return {
        telemetry: { ...next, lowPowerMode: false, thermalState: "nominal", profile: params.profile },
        battery: {}, thermal: {}, sampledAt: new Date(0).toISOString(),
      };
    },
  } as unknown as MacOsPowerThermalAdapter;
}

test("sampler attaches the latest sample and drives the governor on battery", async () => {
  const handle = createLocalHostCouncilChannelService({
    powerSampler: { intervalMs: 20, profile: "balanced", adapter: fakeAdapter([{ powerSource: "ac", batteryPercent: 80 }, { powerSource: "battery", batteryPercent: 15 }]) },
  });
  try {
    const scope = { workspacePath: "/tmp/council-power-sampler" };
    const first = await handle.service.getWorkspaceSnapshot(scope);
    assert.ok(first.workspaceKey);
    await new Promise((resolve) => setTimeout(resolve, 150));
    const later = await handle.service.getWorkspaceSnapshot(scope);
    assert.equal(later.powerSample?.powerSource, "battery");
    assert.equal(later.powerSample?.batteryPercent, 15);
    assert.equal(later.powerAndFleet.lastPowerDecision?.mode, "paused");
  } finally {
    await handle.dispose();
  }
});

test("sampler is off by default", async () => {
  const handle = createLocalHostCouncilChannelService();
  try {
    const snapshot = await handle.service.getWorkspaceSnapshot({ workspacePath: "/tmp/council-power-off" });
    assert.equal(snapshot.powerSample ?? null, null);
  } finally {
    await handle.dispose();
  }
});
