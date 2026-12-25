// Tuner v2 UI (specs/engine-model-tuning.md, "Tuner v2 UI"): the pure view model and the mounted panel with the Host
// facade mocked. Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/tuningV2.row2303.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";

Object.assign(globalThis, { React, localStorage: testDom.window.localStorage });
mock.module(new URL("../src/hooks/useSettingService.ts", import.meta.url), {
  namedExports: { useSettings: () => ({ settings: {}, update: async () => {} }) },
});
const model = await import("../src/settings/local-models/tuningV2Model.js");
const { ModelTuningPanel } = await import("../src/settings/local-models/ModelTuningPanel.js");
const { ServiceProvider } = await import("../src/hooks/useServices.js");
const { OrvletIntlProvider } = await import("../src/i18n/IntlProvider.js");

const m = (decode: number) => ({ shortPrefillTokensPerSecond: decode * 10, shortDecodeTokensPerSecond: decode, longPrefillTokensPerSecond: decode * 8, longDecodeTokensPerSecond: decode, tokens: [[1]] });
const PROFILE = {
  key: { modelIdentity: "m", chip: "Test chip", engineVersion: "1" },
  goal: "fastest" as const,
  chosen: { prefillChunk: 2048 },
  baseline: m(50),
  result: m(60),
  budget: "standard" as const,
  candidates: [
    { knobs: {}, status: "baseline" as const, measurement: m(50), qualityScore: 0.9 },
    { knobs: { prefillChunk: 2048 }, status: "passed" as const, measurement: m(60), qualityScore: 0.9 },
    { knobs: { kvPrecision: "int4" as const }, status: "passed" as const, measurement: m(70), qualityScore: 0.7 },
    { knobs: { parallel: 4 }, status: "passed" as const, measurement: m(40), qualityScore: 0.5 },
    { knobs: { mtpDepth: 3 }, status: "rejected" as const, reason: "different output" },
  ],
  perGoal: { fastest: 2, balanced: 1 },
  createdAt: "2026-10-26T10:00:00.000Z",
};

test("view model: Pareto front drops dominated points, goals label their picks, changes fall back to the chosen knobs", () => {
  const points = model.tuningPoints(PROFILE);
  assert.deepEqual(points.map((p) => [p.index, p.onFront]), [[0, false], [1, true], [2, true], [3, false]]);
  assert.deepEqual(points.find((p) => p.index === 2)!.goals, ["fastest"]);
  const changes = model.changedSettings(PROFILE);
  assert.equal(changes.length, 1);
  assert.deepEqual([changes[0]!.knob, changes[0]!.to, changes[0]!.gainPercent], ["Prompt chunk size", "2048", 20]);
  const lines = model.explainSettings({ ...PROFILE, stale: true, staleReasons: ["macOS was updated."] });
  assert.match(lines[0]!, /standard search; 5 settings were measured/u);
  assert.ok(lines.some((l) => /dropped because the output differed/u.test(l)));
  assert.ok(lines.some((l) => /macOS was updated\. Tune again/u.test(l)));
});

test("view model: the engine's byGoal settings are matched to candidates and the y axis is prompt speed until quality scores exist", () => {
  const noQuality = { ...PROFILE, perGoal: undefined, byGoal: { fastest: { kvPrecision: "int4" as const } }, candidates: PROFILE.candidates.map(({ qualityScore: _q, ...c }) => c) };
  assert.equal(model.tuningYAxis(noQuality), "prefill");
  assert.equal(model.tuningYAxis(PROFILE), "quality");
  assert.deepEqual(model.goalPicks(noQuality), { fastest: 2 });
  assert.deepEqual(model.tuningPoints(noQuality).find((p) => p.index === 2)!.goals, ["fastest"]);
});

test("panel: budget is sent, staged progress shows, chart/changes/explain render, per-goal Apply and stale Re-tune work", async () => {
  const requests: Array<Record<string, unknown>> = [];
  let phase: "idle" | "running" | "done" = "idle";
  let stale = true;
  const service = {
    async orvletEngineTuning(request: Record<string, unknown>) {
      requests.push(request);
      if (request.action === "sampling") return { sampling: [] };
      if (request.action === "start") {
        phase = "done";
        stale = false;
        return { progress: { phase: "done", index: 4, total: 5, candidates: [], profile: PROFILE } };
      }
      if (request.action === "apply") return { progress: { phase: "done", index: 0, total: 0, candidates: [], profile: { ...PROFILE, goal: request.goal } } };
      return { progress: { phase, index: 0, total: 0, candidates: [], profile: phase === "done" || stale ? { ...PROFILE, stale } : null } };
    },
  };
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(
        <ServiceProvider services={{ providerSettingsService: service } as never}>
          <OrvletIntlProvider>
            <ModelTuningPanel model="library/mlx/m" disabled={false} onBusy={() => {}} onError={(message) => assert.fail(message)} />
          </OrvletIntlProvider>
        </ServiceProvider>,
      );
    });
    const q = (id: string) => container.querySelector<HTMLElement>(`[data-testid="${id}"]`);
    assert.ok(q("orvlet-engine-tuning-stale"), "a stale profile offers Re-tune");
    assert.equal(container.querySelectorAll('[data-testid="orvlet-engine-tuning-point"]').length, 4, "chart plots the four measured points");
    assert.ok(q("orvlet-engine-tuning-changes"));
    assert.equal(q("orvlet-engine-tuning-explain"), null);
    await act(async () => q("orvlet-engine-tuning-explain-toggle")!.click());
    assert.match(q("orvlet-engine-tuning-explain")!.textContent ?? "", /Prompt chunk size/u);
    assert.ok(q("orvlet-engine-tuning-budget"), "budget picker is present");

    await act(async () => q("orvlet-engine-retune")!.click());
    assert.deepEqual(requests.find((r) => r.action === "start"), { action: "start", model: "library/mlx/m", goal: "fastest", budget: "quick" });

    await act(async () => q("orvlet-engine-tuning-apply-balanced")!.click());
    assert.deepEqual(requests.find((r) => r.action === "apply"), { action: "apply", model: "library/mlx/m", goal: "balanced" });
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

test("view model: the engine's named stages (coarse, descent, confirm) become stage x of 3; counted stages win", () => {
  assert.deepEqual(model.stagePosition({ stage: "coarse" }), { index: 1, total: 3 });
  assert.deepEqual(model.stagePosition({ stage: "confirm" }), { index: 3, total: 3 });
  assert.deepEqual(model.stagePosition({ stage: "descent", stageIndex: 4, stageTotal: 6 }), { index: 5, total: 6 });
  assert.equal(model.stagePosition({ stage: "unknown" }), null);
  assert.equal(model.stagePosition({}), null);
});
